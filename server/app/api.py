from __future__ import annotations

import hashlib
import json
import re
from datetime import timedelta, timezone
import shutil
from pathlib import Path
from typing import Optional

import numpy as np
import trimesh
from fastapi import APIRouter, Depends, File, Form, HTTPException, Response, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlmodel import Session, select

from . import config, jobs, qrcodes, snaps
from .db import get_session
from .events import hub
from .localization import multiset
from .models import Ad, Anchor, Job, Map, MapVersion, Poi, Route, new_id, now
from .pipeline.geometry import placement_matrix
from .pipeline.run import version_dir

router = APIRouter(prefix="/api")

DUPLICATE_WINDOW_MIN = 10
SOURCE_TYPES = {"mesh", "pointcloud", "e57", "capture", "video360"}
UP_AXES = {"auto", "y", "z", "z_swap"}
MESH_COMPRESSIONS = {"auto", "draco", "meshopt", "none"}
POI_CATEGORIES = {"room", "object", "exit", "stairs", "lift", "toilet", "info", "other"}
SERVED_FILES = re.compile(r"^(mesh\.glb|navmesh\.bin|navmesh\.json|stats\.json|trajectory\.json|objects\.json|textured_mesh\.glb|textured_mesh\.usdz|pointcloud\.pcd|floorplan_\d+\.png)$")


# ---------------------------------------------------------------- helpers


def _aware(t):
    """SQLite returns naive datetimes; they are stored in UTC."""
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def _map_or_404(s: Session, map_id: str) -> Map:
    m = s.get(Map, map_id)
    if not m:
        raise HTTPException(404, "Map not found")
    return m


def _safe_name(name: str) -> str:
    name = Path(name or "upload.bin").name
    return re.sub(r"[^A-Za-z0-9._-]", "_", name)[:120] or "upload.bin"


def _start_version(s: Session, m: Map, upload: UploadFile | None, copy_from: int | None = None) -> Job:
    last = s.exec(select(MapVersion).where(MapVersion.map_id == m.id).order_by(MapVersion.version.desc())).first()
    version = (last.version if last else 0) + 1
    src_dir = version_dir(m.id, version) / "source"
    src_dir.mkdir(parents=True, exist_ok=True)

    if upload is not None:
        fname = _safe_name(upload.filename)
        with open(src_dir / fname, "wb") as fh:
            shutil.copyfileobj(upload.file, fh, length=8 * 1024 * 1024)
    else:
        prev = s.exec(select(MapVersion).where(MapVersion.map_id == m.id, MapVersion.version == copy_from)).one()
        fname = prev.source_file
        # The whole folder: a merged version keeps its scans next to merge.json.
        shutil.copytree(version_dir(m.id, copy_from) / "source", src_dir, dirs_exist_ok=True)

    s.add(MapVersion(map_id=m.id, version=version, source_file=fname))
    job = Job(map_id=m.id, version=version, kind="process")
    s.add(job)
    m.status = "processing" if not m.active_version else m.status
    m.updated_at = now()
    s.add(m)
    s.commit()
    s.refresh(job)
    jobs.enqueue(job.id)
    return job


def _latest_kept(s: Session, m: Map) -> MapVersion | None:
    """Newest version that was not deleted (its stored source is what reprocessing starts from)."""
    return s.exec(select(MapVersion).where(MapVersion.map_id == m.id, MapVersion.status != "deleted")
                  .order_by(MapVersion.version.desc())).first()


def _dir_size(p: Path) -> int:
    return sum(f.stat().st_size for f in p.rglob("*") if f.is_file()) if p.exists() else 0


def _map_detail(s: Session, m: Map) -> dict:
    versions = s.exec(select(MapVersion).where(MapVersion.map_id == m.id, MapVersion.status != "deleted")
                      .order_by(MapVersion.version.desc())).all()
    # Splat training has its own status (GET /maps/{id}/splat): it must not show as the map processing.
    latest_job = s.exec(select(Job).where(Job.map_id == m.id, Job.kind != "splat").order_by(Job.created_at.desc())).first()
    active = next((v for v in versions if v.version == m.active_version), None)
    return {
        **m.model_dump(),
        "stats": json.loads(active.stats_json) if active else None,
        "versions": [{"version": v.version, "status": v.status, "source_file": v.source_file, "created_at": v.created_at} for v in versions],
        "job": latest_job.model_dump() if latest_job else None,
        "placement": json.loads(m.placement_json or "{}"),
        "nav_edits": json.loads(m.nav_edits_json or "[]"),
        "mesh_edits": json.loads(m.mesh_edits_json or "[]"),
        "providers": {"qr": True, "multiset": multiset.available() and bool(m.multiset_map_code), "vps": False,
                      "visual": bool(active) and (version_dir(m.id, m.active_version) / "features.npz").exists(),
                      "geometry": bool(active)},
    }


# ---------------------------------------------------------------- maps


@router.get("/health")
def health():
    return {"ok": True, "multiset": multiset.available(), "public_url": config.PUBLIC_URL}


@router.get("/maps")
def list_maps(s: Session = Depends(get_session)):
    maps = s.exec(select(Map).order_by(Map.updated_at.desc())).all()
    out = []
    for m in maps:
        pois = len(s.exec(select(Poi.id).where(Poi.map_id == m.id)).all())
        anchors = len(s.exec(select(Anchor.id).where(Anchor.map_id == m.id)).all())
        ads = len(s.exec(select(Ad.id).where(Ad.map_id == m.id)).all())
        out.append({**m.model_dump(), "poi_count": pois, "anchor_count": anchors, "ad_count": ads})
    return out


@router.post("/maps")
def create_map(
    name: str = Form(...),
    source_type: str = Form("mesh"),
    venue: Optional[str] = Form(None),
    up_axis: str = Form("auto"),
    unit_scale: float = Form(1.0),
    multiset_map_code: Optional[str] = Form(None),
    file: UploadFile = File(...),
    s: Session = Depends(get_session),
):
    if source_type not in SOURCE_TYPES:
        raise HTTPException(400, f"source_type must be one of {sorted(SOURCE_TYPES)}")
    if up_axis not in UP_AXES:
        raise HTTPException(400, f"up_axis must be one of {sorted(UP_AXES)}")
    # Same file again within a few minutes (double tap on Finish, a retried upload): reuse that map
    # instead of creating and processing a duplicate.
    digest = hashlib.sha256()
    while chunk := file.file.read(8 * 1024 * 1024):
        digest.update(chunk)
    file.file.seek(0)
    sha = digest.hexdigest()
    # Same file under the same name: a repeat. The same file under another name is meant as a new map.
    recent = s.exec(select(Map).where(Map.source_sha256 == sha, Map.name == name).order_by(Map.created_at.desc())).first()
    if recent and _aware(recent.created_at) > now() - timedelta(minutes=DUPLICATE_WINDOW_MIN):
        job = s.exec(select(Job).where(Job.map_id == recent.id).order_by(Job.created_at.desc())).first()
        return {"map": recent.model_dump(), "job": job.model_dump() if job else None, "duplicate": True}
    m = Map(name=name, venue=venue, source_type=source_type, up_axis=up_axis, unit_scale=unit_scale,
            multiset_map_code=multiset_map_code or None, source_sha256=sha)
    s.add(m)
    s.commit()
    s.refresh(m)
    job = _start_version(s, m, file)
    s.refresh(m)  # the commit inside _start_version expired it
    return {"map": m.model_dump(), "job": job.model_dump()}


@router.get("/maps/{map_id}")
def get_map(map_id: str, s: Session = Depends(get_session)):
    return _map_detail(s, _map_or_404(s, map_id))


class MapPatch(BaseModel):
    name: Optional[str] = None
    venue: Optional[str] = None
    up_axis: Optional[str] = None
    unit_scale: Optional[float] = None
    multiset_map_code: Optional[str] = None
    mesh_compression: Optional[str] = None


@router.patch("/maps/{map_id}")
async def patch_map(map_id: str, body: MapPatch, s: Session = Depends(get_session)):
    m = _map_or_404(s, map_id)
    data = body.model_dump(exclude_unset=True)
    if "up_axis" in data and data["up_axis"] not in UP_AXES:
        raise HTTPException(400, "Invalid up_axis")
    if "mesh_compression" in data and data["mesh_compression"] not in MESH_COMPRESSIONS:
        raise HTTPException(400, f"mesh_compression must be one of {sorted(MESH_COMPRESSIONS)}")
    for k, v in data.items():
        setattr(m, k, v)
    m.updated_at = now()
    s.add(m)
    s.commit()
    s.refresh(m)
    await hub.publish(m.id, "map", m.model_dump())
    return _map_detail(s, m)


@router.post("/maps/{map_id}/versions")
def upload_version(map_id: str, file: UploadFile = File(...), s: Session = Depends(get_session)):
    """Upload a rescan. It must be in the same frame for POIs and anchors to stay put."""
    m = _map_or_404(s, map_id)
    return _start_version(s, m, file).model_dump()


@router.post("/maps/{map_id}/reprocess")
def reprocess(map_id: str, s: Session = Depends(get_session)):
    m = _map_or_404(s, map_id)
    last = _latest_kept(s, m)
    if not last:
        raise HTTPException(400, "Nothing to reprocess")
    return _start_version(s, m, None, copy_from=last.version).model_dump()


class Placement(BaseModel):
    tx: float = 0.0
    ty: float = 0.0
    tz: float = 0.0
    yaw: float = 0.0  # degrees about +Y
    pitch: float = 0.0  # degrees about +X
    roll: float = 0.0  # degrees about +Z


def _mover(delta: np.ndarray):
    """Point and orientation mappers for a rigid 4x4 transform."""
    w, x, y, z = trimesh.transformations.quaternion_from_matrix(delta)

    def point(px: float, py: float, pz: float) -> tuple[float, float, float]:
        p = delta @ np.array([px, py, pz, 1.0])
        return float(p[0]), float(p[1]), float(p[2])

    def quat(qx: float, qy: float, qz: float, qw: float) -> tuple[float, float, float, float]:
        # q' = q_delta * q, returned as (x, y, z, w)
        return (
            float(w * qx + x * qw + y * qz - z * qy),
            float(w * qy - x * qz + y * qw + z * qx),
            float(w * qz + x * qy - y * qx + z * qw),
            float(w * qw - x * qx - y * qy - z * qz),
        )

    return point, quat


def _move_edits(edits: list[dict], delta: np.ndarray) -> list[dict]:
    """Floor brush strokes follow the map. They stay horizontal, so only yaw and translation apply exactly."""
    point, _ = _mover(delta)
    out = []
    for e in edits:
        pts = [point(p[0], e.get("y", 0), p[1]) for p in e.get("points", [])]
        out.append({**e, "y": round(sum(p[1] for p in pts) / len(pts), 3) if pts else e.get("y", 0),
                    "points": [[round(p[0], 3), round(p[2], 3)] for p in pts]})
    return out


def _move_mesh_edits(edits: list[dict], delta: np.ndarray) -> list[dict]:
    """Model edits follow the map: chop boxes carry their own frame, eraser strokes move point by point."""
    point, _ = _mover(delta)
    out = []
    for e in edits:
        if e.get("op") == "box":
            m = np.array(e.get("matrix") or np.eye(4).reshape(-1), dtype=float).reshape(4, 4)
            e = {**e, "matrix": (delta @ m).reshape(-1).tolist()}
        elif e.get("op") == "erase":
            e = {**e, "points": [[round(v, 3) for v in point(*p)] for p in e.get("points", [])]}
        out.append(e)
    return out


@router.post("/maps/{map_id}/placement")
async def set_placement(map_id: str, body: Placement, s: Session = Depends(get_session)):
    """Move/rotate the whole map (e.g. put the floor on y = 0). POIs, QR anchors and ads move with it,
    then the map is reprocessed so the mesh, floor plans and navmesh match."""
    m = _map_or_404(s, map_id)
    old = json.loads(m.placement_json or "{}")
    new = body.model_dump()
    delta = placement_matrix(new) @ np.linalg.inv(placement_matrix(old))
    move, turn = _mover(delta)

    for poi in s.exec(select(Poi).where(Poi.map_id == m.id)).all():
        poi.x, poi.y, poi.z = move(poi.x, poi.y, poi.z)
        s.add(poi)
    for a in s.exec(select(Anchor).where(Anchor.map_id == m.id)).all():
        a.x, a.y, a.z = move(a.x, a.y, a.z)
        a.qx, a.qy, a.qz, a.qw = turn(a.qx, a.qy, a.qz, a.qw)
        s.add(a)
    for ad in s.exec(select(Ad).where(Ad.map_id == m.id)).all():
        ad.x, ad.y, ad.z = move(ad.x, ad.y, ad.z)
        ad.qx, ad.qy, ad.qz, ad.qw = turn(ad.qx, ad.qy, ad.qz, ad.qw)
        s.add(ad)
    for r in s.exec(select(Route).where(Route.map_id == m.id)).all():
        r.points_json = json.dumps([list(move(*p)) for p in json.loads(r.points_json)])
        s.add(r)
    m.nav_edits_json = json.dumps(_move_edits(json.loads(m.nav_edits_json or "[]"), delta))
    m.mesh_edits_json = json.dumps(_move_mesh_edits(json.loads(m.mesh_edits_json or "[]"), delta))
    m.placement_json = json.dumps(new)
    s.add(m)
    s.commit()

    last = _latest_kept(s, m)
    job = _start_version(s, m, None, copy_from=last.version) if last else None
    await hub.publish(m.id, "placement", {"placement": new})
    s.refresh(m)
    return {"map": _map_detail(s, m), "job": job.model_dump() if job else None}


def _copy_features(version: Path, dst: Path) -> None:
    """Carry a scan's visual features into a merge (maps without them merge fine, just without VPS there)."""
    src = version / "features.npz"
    if src.exists():
        shutil.copyfile(src, dst)


class MergePart(BaseModel):
    map_id: str
    placement: Placement = Placement()


class MergeIn(BaseModel):
    parts: list[MergePart]
    copy_content: bool = True  # also copy POIs, QR anchors, routes and floor brush strokes of the merged scans


@router.post("/maps/{map_id}/merge")
async def merge_maps(map_id: str, body: MergeIn, s: Session = Depends(get_session)):
    """Merge other scans into this map as a new version. This map's current mesh stays where it is;
    each other scan is placed by its own transform (aligned in the editor first). Content of the
    merged maps is copied into this map, moved by the same transform. The source maps are kept."""
    m = _map_or_404(s, map_id)
    if not m.active_version:
        raise HTTPException(400, "This map has no processed version to merge into")
    if not body.parts:
        raise HTTPException(400, "Choose at least one scan to merge")
    others = []
    for part in body.parts:
        o = _map_or_404(s, part.map_id)
        if o.id == m.id:
            raise HTTPException(400, "A map cannot be merged with itself")
        if not o.active_version or not (version_dir(o.id, o.active_version) / "mesh.glb").exists():
            raise HTTPException(400, f'"{o.name}" has no processed mesh yet')
        others.append((o, placement_matrix(part.placement.model_dump())))

    last = s.exec(select(MapVersion).where(MapVersion.map_id == m.id).order_by(MapVersion.version.desc())).first()
    version = last.version + 1
    src_dir = version_dir(m.id, version) / "source"
    src_dir.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(version_dir(m.id, m.active_version) / "mesh.glb", src_dir / "scan_0.glb")
    _copy_features(version_dir(m.id, m.active_version), src_dir / "scan_0.features.npz")
    parts = [{"file": "scan_0.glb", "name": m.name, "matrix": np.eye(4).reshape(-1).tolist()}]
    for i, (o, mat) in enumerate(others, start=1):
        shutil.copyfile(version_dir(o.id, o.active_version) / "mesh.glb", src_dir / f"scan_{i}.glb")
        _copy_features(version_dir(o.id, o.active_version), src_dir / f"scan_{i}.features.npz")
        parts.append({"file": f"scan_{i}.glb", "name": o.name, "matrix": mat.reshape(-1).tolist()})
    (src_dir / "merge.json").write_text(json.dumps({"parts": parts}, indent=2))

    if body.copy_content:
        edits = json.loads(m.nav_edits_json or "[]")
        for o, mat in others:
            move, turn = _mover(mat)
            ids: dict[str, str] = {}
            for p in s.exec(select(Poi).where(Poi.map_id == o.id)).all():
                x, y, z = move(p.x, p.y, p.z)
                copy = Poi(map_id=m.id, name=p.name, category=p.category, description=p.description, x=x, y=y, z=z,
                           floor=p.floor, tags_json=p.tags_json, created_by=p.created_by)
                s.add(copy)
                ids[p.id] = copy.id
            for a in s.exec(select(Anchor).where(Anchor.map_id == o.id)).all():
                x, y, z = move(a.x, a.y, a.z)
                qx, qy, qz, qw = turn(a.qx, a.qy, a.qz, a.qw)
                s.add(Anchor(map_id=m.id, label=a.label, size_m=a.size_m, x=x, y=y, z=z, qx=qx, qy=qy, qz=qz, qw=qw))
            for ad in s.exec(select(Ad).where(Ad.map_id == o.id)).all():
                x, y, z = move(ad.x, ad.y, ad.z)
                qx, qy, qz, qw = turn(ad.qx, ad.qy, ad.qz, ad.qw)
                copy = Ad(**ad.model_dump(exclude={"id", "map_id", "x", "y", "z", "qx", "qy", "qz", "qw", "views", "clicks",
                                                   "created_at", "updated_at"}),
                          map_id=m.id, x=x, y=y, z=z, qx=qx, qy=qy, qz=qz, qw=qw)
                if ad.media_file and (_ad_dir(o.id) / ad.media_file).exists():
                    _ad_dir(m.id).mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(_ad_dir(o.id) / ad.media_file, _ad_dir(m.id) / ad.media_file)
                s.add(copy)
            for r in s.exec(select(Route).where(Route.map_id == o.id)).all():
                if r.from_poi in ids and r.to_poi in ids:
                    s.add(Route(map_id=m.id, name=r.name, from_poi=ids[r.from_poi], to_poi=ids[r.to_poi], two_way=r.two_way,
                                points_json=json.dumps([list(move(*pt)) for pt in json.loads(r.points_json)])))
            edits += _move_edits(json.loads(o.nav_edits_json or "[]"), mat)
        m.nav_edits_json = json.dumps(edits)

    # The current mesh (with its placement) is baked into scan_0, so the merged map starts unplaced.
    m.placement_json = json.dumps(Placement().model_dump())
    # Model edits are baked into scan_0 too (re-applying a chop box would cut off the merged scans).
    m.mesh_edits_json = "[]"
    s.add(MapVersion(map_id=m.id, version=version, source_file="merge.json"))
    job = Job(map_id=m.id, version=version, kind="process")
    s.add(job)
    m.updated_at = now()
    s.add(m)
    s.commit()
    s.refresh(job)
    jobs.enqueue(job.id)
    s.refresh(m)
    await hub.publish(m.id, "content.reload", {})
    return {"map": _map_detail(s, m), "job": job.model_dump()}


class NavEdit(BaseModel):
    mode: str = "floor"  # floor | block
    y: float
    radius: float = 0.5
    points: list[list[float]]  # [[x, z], ...]


class NavEditsIn(BaseModel):
    edits: list[NavEdit]
    rebuild: bool = True


@router.put("/maps/{map_id}/nav-edits")
async def set_nav_edits(map_id: str, body: NavEditsIn, s: Session = Depends(get_session)):
    """Replace the floor brush strokes and rebuild the navmesh of the active version in place."""
    m = _map_or_404(s, map_id)
    for e in body.edits:
        if e.mode not in ("floor", "block"):
            raise HTTPException(400, "mode must be floor or block")
        if not 0.05 <= e.radius <= 5 or not e.points or any(len(p) != 2 for p in e.points):
            raise HTTPException(400, "Each stroke needs a radius of 0.05-5 m and [x, z] points")
    m.nav_edits_json = json.dumps([e.model_dump() for e in body.edits])
    m.updated_at = now()
    s.add(m)
    job = None
    if body.rebuild and m.active_version:
        job = Job(map_id=m.id, version=m.active_version, kind="navmesh")
        s.add(job)
    s.commit()
    if job:
        s.refresh(job)
        jobs.enqueue(job.id)
    s.refresh(m)
    await hub.publish(m.id, "map", m.model_dump())
    return {"map": _map_detail(s, m), "job": job.model_dump() if job else None}


class MeshEdit(BaseModel):
    op: str  # box | erase | floaters
    mode: Optional[str] = None  # box: keep | remove
    min: Optional[list[float]] = None
    max: Optional[list[float]] = None
    matrix: Optional[list[float]] = None
    radius: Optional[float] = None
    points: Optional[list[list[float]]] = None
    min_area: Optional[float] = None


class MeshEditsIn(BaseModel):
    edits: list[MeshEdit]


@router.put("/maps/{map_id}/mesh-edits")
async def set_mesh_edits(map_id: str, body: MeshEditsIn, s: Session = Depends(get_session)):
    """Replace the model edits (chop boxes, eraser strokes, floater cleanup) and reprocess as a new version.
    The uploaded source is untouched, so removing an edit and saving brings that part back."""
    m = _map_or_404(s, map_id)
    edits = []
    for e in body.edits:
        if e.op == "box":
            if e.mode not in ("keep", "remove") or len(e.min or []) != 3 or len(e.max or []) != 3 or any(a >= b for a, b in zip(e.min, e.max)):
                raise HTTPException(400, "A chop box needs mode keep or remove and min < max on every axis")
            if e.matrix is not None and len(e.matrix) != 16:
                raise HTTPException(400, "matrix must have 16 values")
        elif e.op == "erase":
            if not e.points or any(len(p) != 3 for p in e.points) or not 0.01 <= (e.radius or 0) <= 5:
                raise HTTPException(400, "An eraser stroke needs [x, y, z] points and a radius of 0.01-5 m")
        elif e.op == "floaters":
            if not 0 < (e.min_area or 0) <= 100:
                raise HTTPException(400, "min_area must be between 0 and 100 m2")
        else:
            raise HTTPException(400, "op must be box, erase or floaters")
        edits.append(e.model_dump(exclude_none=True))
    m.mesh_edits_json = json.dumps(edits)
    s.add(m)
    s.commit()
    last = _latest_kept(s, m)
    job = _start_version(s, m, None, copy_from=last.version) if last else None
    s.refresh(m)
    await hub.publish(m.id, "map", m.model_dump())
    return {"map": _map_detail(s, m), "job": job.model_dump() if job else None}


@router.post("/maps/{map_id}/versions/{version}/activate")
async def activate_version(map_id: str, version: int, s: Session = Depends(get_session)):
    m = _map_or_404(s, map_id)
    mv = s.exec(select(MapVersion).where(MapVersion.map_id == m.id, MapVersion.version == version)).first()
    if not mv or mv.status != "ready":
        raise HTTPException(400, "Only a processed version can be activated")
    m.active_version = version
    m.updated_at = now()
    s.add(m)
    s.commit()
    s.refresh(m)
    await hub.publish(m.id, "map", m.model_dump())
    return _map_detail(s, m)


@router.delete("/maps/{map_id}/versions/{version}")
async def delete_version(map_id: str, version: int, s: Session = Depends(get_session)):
    """Delete one version's files (processed outputs and its uploaded source). The row stays, marked deleted, so
    version numbers are never reused (phones may still cache files of the old number)."""
    m = _map_or_404(s, map_id)
    mv = s.exec(select(MapVersion).where(MapVersion.map_id == m.id, MapVersion.version == version)).first()
    if not mv or mv.status == "deleted":
        raise HTTPException(404, "Version not found")
    if version == m.active_version:
        raise HTTPException(400, "This is the active version. Activate another version first.")
    busy = s.exec(select(Job).where(Job.map_id == m.id, Job.version == version, Job.status.in_(["queued", "running"]))).first()
    if busy or mv.status == "processing":
        raise HTTPException(400, "This version is still processing. Wait until it finishes or fails.")
    kept = s.exec(select(MapVersion).where(MapVersion.map_id == m.id, MapVersion.status != "deleted")).all()
    if len(kept) <= 1:
        raise HTTPException(400, "This is the map's only version. Delete the map instead.")
    d = version_dir(m.id, version)
    freed = _dir_size(d)
    shutil.rmtree(d, ignore_errors=True)
    mv.status = "deleted"
    mv.stats_json = "{}"
    s.add(mv)
    for job in s.exec(select(Job).where(Job.map_id == m.id, Job.version == version)).all():
        s.delete(job)  # its messages (e.g. an old failure) would otherwise still show as the map's last job
    m.updated_at = now()
    s.add(m)
    s.commit()
    s.refresh(m)
    await hub.publish(m.id, "map", m.model_dump())
    return {"map": _map_detail(s, m), "freed_bytes": freed}


@router.delete("/maps/{map_id}")
def delete_map(map_id: str, s: Session = Depends(get_session)):
    m = _map_or_404(s, map_id)
    for model in (Route, Poi, Anchor, Ad, Job, MapVersion):
        for row in s.exec(select(model).where(model.map_id == m.id)).all():
            s.delete(row)
    s.delete(m)
    s.commit()
    shutil.rmtree(version_dir(map_id, 0).parent, ignore_errors=True)
    shutil.rmtree(_ad_dir(map_id), ignore_errors=True)
    return {"ok": True}


@router.get("/maps/{map_id}/files/{name}")
def get_file(map_id: str, name: str, v: Optional[int] = None, s: Session = Depends(get_session)):
    m = _map_or_404(s, map_id)
    if not SERVED_FILES.match(name):
        raise HTTPException(404, "Unknown file")
    version = v or m.active_version
    path = version_dir(m.id, version) / name
    if not version or not path.exists():
        raise HTTPException(404, "File not available yet")
    media = {".glb": "model/gltf-binary", ".usdz": "model/vnd.usdz+zip", ".pcd": "application/octet-stream"}.get(path.suffix)  # Quick Look needs the USDZ type
    disposition = {"Content-Disposition": f'attachment; filename="{m.name}_{name}"'} if path.suffix in (".pcd",) else {}
    return FileResponse(path, media_type=media, headers={"Cache-Control": "private, max-age=60", **disposition})


# ---------------------------------------------------------------- POIs


class PoiIn(BaseModel):
    name: str
    category: str = "room"
    description: str = ""
    x: float
    y: float
    z: float
    floor: int = 0
    tags: list[str] = []
    created_by: str = "portal"


class PoiPatch(BaseModel):
    name: Optional[str] = None
    category: Optional[str] = None
    description: Optional[str] = None
    x: Optional[float] = None
    y: Optional[float] = None
    z: Optional[float] = None
    floor: Optional[int] = None
    tags: Optional[list[str]] = None


def _clean_tags(tags: list[str]) -> str:
    """Trimmed, de-duplicated (case-insensitive), at most 30 tags of up to 60 characters."""
    out: list[str] = []
    for t in tags:
        t = " ".join(str(t).split())[:60]
        if t and t.lower() not in {o.lower() for o in out}:
            out.append(t)
    return json.dumps(out[:30])


def _poi_out(p: Poi) -> dict:
    d = p.model_dump(exclude={"tags_json"})
    d["tags"] = json.loads(p.tags_json or "[]")
    return d


@router.get("/maps/{map_id}/pois")
def list_pois(map_id: str, s: Session = Depends(get_session)):
    _map_or_404(s, map_id)
    return [_poi_out(p) for p in s.exec(select(Poi).where(Poi.map_id == map_id).order_by(Poi.name)).all()]


@router.post("/maps/{map_id}/pois")
async def create_poi(map_id: str, body: PoiIn, s: Session = Depends(get_session)):
    _map_or_404(s, map_id)
    if body.category not in POI_CATEGORIES:
        raise HTTPException(400, f"category must be one of {sorted(POI_CATEGORIES)}")
    poi = Poi(map_id=map_id, tags_json=_clean_tags(body.tags), **body.model_dump(exclude={"tags"}))
    s.add(poi)
    s.commit()
    s.refresh(poi)
    await hub.publish(map_id, "poi.created", _poi_out(poi))
    return _poi_out(poi)


@router.patch("/pois/{poi_id}")
async def update_poi(poi_id: str, body: PoiPatch, s: Session = Depends(get_session)):
    poi = s.get(Poi, poi_id)
    if not poi:
        raise HTTPException(404, "POI not found")
    data = body.model_dump(exclude_unset=True)
    if "category" in data and data["category"] not in POI_CATEGORIES:
        raise HTTPException(400, "Invalid category")
    if "tags" in data:
        poi.tags_json = _clean_tags(data.pop("tags") or [])
    for k, v in data.items():
        setattr(poi, k, v)
    poi.updated_at = now()
    s.add(poi)
    s.commit()
    s.refresh(poi)
    await hub.publish(poi.map_id, "poi.updated", _poi_out(poi))
    return _poi_out(poi)


@router.delete("/pois/{poi_id}")
async def delete_poi(poi_id: str, s: Session = Depends(get_session)):
    poi = s.get(Poi, poi_id)
    if not poi:
        raise HTTPException(404, "POI not found")
    map_id = poi.map_id
    routes = s.exec(select(Route).where((Route.from_poi == poi_id) | (Route.to_poi == poi_id))).all()
    for r in routes:  # a route without both ends is meaningless
        s.delete(r)
    s.delete(poi)
    s.commit()
    for r in routes:
        await hub.publish(map_id, "route.deleted", {"id": r.id})
    await hub.publish(map_id, "poi.deleted", {"id": poi_id})
    return {"ok": True}


# ---------------------------------------------------------------- routes between POIs


class RouteIn(BaseModel):
    name: str = ""
    from_poi: str
    to_poi: str
    two_way: bool = True
    points: list[list[float]]


class RoutePatch(BaseModel):
    name: Optional[str] = None
    from_poi: Optional[str] = None
    to_poi: Optional[str] = None
    two_way: Optional[bool] = None
    points: Optional[list[list[float]]] = None


def _route_out(r: Route) -> dict:
    d = r.model_dump(exclude={"points_json"})
    d["points"] = json.loads(r.points_json)
    return d


def _check_route(s: Session, map_id: str, from_poi: str, to_poi: str, points: list[list[float]] | None) -> None:
    for pid in (from_poi, to_poi):
        p = s.get(Poi, pid)
        if not p or p.map_id != map_id:
            raise HTTPException(400, "Both ends of a route must be POIs of this map")
    if from_poi == to_poi:
        raise HTTPException(400, "A route needs two different POIs")
    if points is not None and (len(points) < 2 or len(points) > 2000 or any(len(p) != 3 for p in points)):
        raise HTTPException(400, "points must be 2 to 2000 [x, y, z] triples")


@router.get("/maps/{map_id}/routes")
def list_routes(map_id: str, s: Session = Depends(get_session)):
    _map_or_404(s, map_id)
    return [_route_out(r) for r in s.exec(select(Route).where(Route.map_id == map_id).order_by(Route.created_at)).all()]


@router.post("/maps/{map_id}/routes")
async def create_route(map_id: str, body: RouteIn, s: Session = Depends(get_session)):
    _map_or_404(s, map_id)
    _check_route(s, map_id, body.from_poi, body.to_poi, body.points)
    r = Route(map_id=map_id, name=body.name, from_poi=body.from_poi, to_poi=body.to_poi, two_way=body.two_way,
              points_json=json.dumps(body.points))
    s.add(r)
    s.commit()
    s.refresh(r)
    await hub.publish(map_id, "route.created", _route_out(r))
    return _route_out(r)


@router.patch("/routes/{route_id}")
async def update_route(route_id: str, body: RoutePatch, s: Session = Depends(get_session)):
    r = s.get(Route, route_id)
    if not r:
        raise HTTPException(404, "Route not found")
    data = body.model_dump(exclude_unset=True)
    _check_route(s, r.map_id, data.get("from_poi", r.from_poi), data.get("to_poi", r.to_poi), data.get("points"))
    if "points" in data:
        r.points_json = json.dumps(data.pop("points"))
    for k, v in data.items():
        setattr(r, k, v)
    r.updated_at = now()
    s.add(r)
    s.commit()
    s.refresh(r)
    await hub.publish(r.map_id, "route.updated", _route_out(r))
    return _route_out(r)


@router.delete("/routes/{route_id}")
async def delete_route(route_id: str, s: Session = Depends(get_session)):
    r = s.get(Route, route_id)
    if not r:
        raise HTTPException(404, "Route not found")
    map_id = r.map_id
    s.delete(r)
    s.commit()
    await hub.publish(map_id, "route.deleted", {"id": route_id})
    return {"ok": True}


# ---------------------------------------------------------------- QR anchors


class AnchorIn(BaseModel):
    label: str
    size_m: float = 0.20
    x: float
    y: float
    z: float
    qx: float = 0.0
    qy: float = 0.0
    qz: float = 0.0
    qw: float = 1.0


class AnchorPatch(BaseModel):
    label: Optional[str] = None
    size_m: Optional[float] = None
    x: Optional[float] = None
    y: Optional[float] = None
    z: Optional[float] = None
    qx: Optional[float] = None
    qy: Optional[float] = None
    qz: Optional[float] = None
    qw: Optional[float] = None


def _anchor_out(a: Anchor) -> dict:
    return {**a.model_dump(), "url": qrcodes.anchor_url(a.map_id, a.id)}


@router.get("/maps/{map_id}/anchors")
def list_anchors(map_id: str, s: Session = Depends(get_session)):
    _map_or_404(s, map_id)
    return [_anchor_out(a) for a in s.exec(select(Anchor).where(Anchor.map_id == map_id).order_by(Anchor.label)).all()]


@router.post("/maps/{map_id}/anchors")
async def create_anchor(map_id: str, body: AnchorIn, s: Session = Depends(get_session)):
    _map_or_404(s, map_id)
    if not 0.05 <= body.size_m <= 1.0:
        raise HTTPException(400, "size_m must be between 0.05 and 1.0")
    a = Anchor(map_id=map_id, **body.model_dump())
    s.add(a)
    s.commit()
    s.refresh(a)
    await hub.publish(map_id, "anchor.created", _anchor_out(a))
    return _anchor_out(a)


@router.patch("/anchors/{anchor_id}")
async def update_anchor(anchor_id: str, body: AnchorPatch, s: Session = Depends(get_session)):
    a = s.get(Anchor, anchor_id)
    if not a:
        raise HTTPException(404, "Anchor not found")
    for k, v in body.model_dump(exclude_unset=True).items():
        setattr(a, k, v)
    s.add(a)
    s.commit()
    s.refresh(a)
    await hub.publish(a.map_id, "anchor.updated", _anchor_out(a))
    return _anchor_out(a)


@router.delete("/anchors/{anchor_id}")
async def delete_anchor(anchor_id: str, s: Session = Depends(get_session)):
    a = s.get(Anchor, anchor_id)
    if not a:
        raise HTTPException(404, "Anchor not found")
    map_id = a.map_id
    s.delete(a)
    s.commit()
    await hub.publish(map_id, "anchor.deleted", {"id": anchor_id})
    return {"ok": True}


@router.get("/anchors/{anchor_id}/qr.{fmt}")
def anchor_qr(anchor_id: str, fmt: str, s: Session = Depends(get_session)):
    if fmt not in ("png", "pdf"):
        raise HTTPException(404, "Use .png or .pdf")
    a = s.get(Anchor, anchor_id)
    if not a:
        raise HTTPException(404, "Anchor not found")
    m = s.get(Map, a.map_id)
    img = qrcodes.render_sheet(m.name, a.label, a.id, m.id, a.size_m)
    media = "application/pdf" if fmt == "pdf" else "image/png"
    filename = f"spatialiq-qr-{re.sub(r'[^A-Za-z0-9]+', '-', a.label).strip('-') or a.id}.{fmt}"
    return Response(qrcodes.to_bytes(img, fmt), media_type=media,
                    headers={"Content-Disposition": f'inline; filename="{filename}"'})


# ---------------------------------------------------------------- ads (marketing panels)

AD_KINDS = {"image", "video", "youtube"}
AD_MEDIA = {
    "image": {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"},
    "video": {".mp4": "video/mp4", ".webm": "video/webm"},  # plays on Android Chrome (MOV often does not)
}
AD_MAX_BYTES = 200 * 1024 * 1024
YOUTUBE_URL = re.compile(r"(?:youtu\.be/|youtube(?:-nocookie)?\.com/(?:watch\?(?:.*&)?v=|embed/|shorts/|live/|v/))([A-Za-z0-9_-]{11})")


def _ad_dir(map_id: str) -> Path:
    return config.ADS_DIR / map_id


def _youtube_id(url: str) -> str:
    """Video id from a YouTube link (watch, youtu.be, shorts, embed, live) or a bare 11-character id."""
    url = url.strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", url):
        return url
    m = YOUTUBE_URL.search(url)
    if not m:
        raise HTTPException(400, "Not a YouTube link. Paste the video's address, e.g. https://youtu.be/…")
    return m.group(1)


def _check_link(url: str) -> str:
    url = url.strip()
    if url and not re.match(r"^https?://", url, re.I):
        raise HTTPException(400, "The link must start with http:// or https://")
    return url


class AdIn(BaseModel):
    title: str
    kind: str = "image"
    youtube_url: str = ""
    link_url: str = ""
    cta: str = "Learn more"
    width_m: float = 1.0
    height_m: float = 0.5625
    x: float
    y: float
    z: float
    qx: float = 0.0
    qy: float = 0.0
    qz: float = 0.0
    qw: float = 1.0
    active: bool = True


class AdPatch(BaseModel):
    title: Optional[str] = None
    youtube_url: Optional[str] = None
    link_url: Optional[str] = None
    cta: Optional[str] = None
    width_m: Optional[float] = None
    height_m: Optional[float] = None
    x: Optional[float] = None
    y: Optional[float] = None
    z: Optional[float] = None
    qx: Optional[float] = None
    qy: Optional[float] = None
    qz: Optional[float] = None
    qw: Optional[float] = None
    active: Optional[bool] = None


class AdEvent(BaseModel):
    type: str  # view | click


def _ad_out(a: Ad) -> dict:
    # The file name changes with every upload, so it doubles as a cache buster.
    return {**a.model_dump(), "media_url": f"/api/ads/{a.id}/media?f={a.media_file}" if a.media_file else None}


def _check_size(w: float | None, h: float | None) -> None:
    for v in (w, h):
        if v is not None and not 0.1 <= v <= 20:
            raise HTTPException(400, "Ad width and height must be between 0.1 and 20 m")


def _ad_or_404(s: Session, ad_id: str) -> Ad:
    a = s.get(Ad, ad_id)
    if not a:
        raise HTTPException(404, "Ad not found")
    return a


@router.get("/maps/{map_id}/ads")
def list_ads(map_id: str, s: Session = Depends(get_session)):
    _map_or_404(s, map_id)
    return [_ad_out(a) for a in s.exec(select(Ad).where(Ad.map_id == map_id).order_by(Ad.title)).all()]


@router.post("/maps/{map_id}/ads")
async def create_ad(map_id: str, body: AdIn, s: Session = Depends(get_session)):
    """Create an ad. Image and video ads then get their file with POST /ads/{id}/media."""
    _map_or_404(s, map_id)
    if body.kind not in AD_KINDS:
        raise HTTPException(400, "kind must be image, video or youtube")
    if not body.title.strip():
        raise HTTPException(400, "Give the ad a title")
    _check_size(body.width_m, body.height_m)
    data = body.model_dump(exclude={"youtube_url"})
    data["link_url"] = _check_link(body.link_url)
    data["youtube_id"] = _youtube_id(body.youtube_url) if body.kind == "youtube" else None
    a = Ad(map_id=map_id, **data)
    s.add(a)
    s.commit()
    s.refresh(a)
    await hub.publish(map_id, "ad.created", _ad_out(a))
    return _ad_out(a)


@router.patch("/ads/{ad_id}")
async def update_ad(ad_id: str, body: AdPatch, s: Session = Depends(get_session)):
    a = _ad_or_404(s, ad_id)
    data = body.model_dump(exclude_unset=True)
    _check_size(data.get("width_m"), data.get("height_m"))
    if "link_url" in data:
        data["link_url"] = _check_link(data["link_url"] or "")
    if "youtube_url" in data:
        url = data.pop("youtube_url")
        if a.kind == "youtube":
            a.youtube_id = _youtube_id(url or "")
    for k, v in data.items():
        setattr(a, k, v)
    a.updated_at = now()
    s.add(a)
    s.commit()
    s.refresh(a)
    await hub.publish(a.map_id, "ad.updated", _ad_out(a))
    return _ad_out(a)


@router.delete("/ads/{ad_id}")
async def delete_ad(ad_id: str, s: Session = Depends(get_session)):
    a = _ad_or_404(s, ad_id)
    map_id, media = a.map_id, a.media_file
    s.delete(a)
    s.commit()
    if media:
        (_ad_dir(map_id) / media).unlink(missing_ok=True)
    await hub.publish(map_id, "ad.deleted", {"id": ad_id})
    return {"ok": True}


@router.post("/ads/{ad_id}/media")
async def upload_ad_media(ad_id: str, file: UploadFile = File(...), s: Session = Depends(get_session)):
    """Set or replace the picture (PNG, JPEG, WebP) or video (MP4, WebM) of an image or video ad."""
    a = _ad_or_404(s, ad_id)
    allowed = AD_MEDIA.get(a.kind)
    if not allowed:
        raise HTTPException(400, "YouTube ads have no uploaded file")
    ext = Path(file.filename or "").suffix.lower()
    if ext not in allowed:
        raise HTTPException(400, f"Use a {', '.join(e.lstrip('.').upper() for e in allowed)} file for a {a.kind} ad")
    folder = _ad_dir(a.map_id)
    folder.mkdir(parents=True, exist_ok=True)
    name = f"{a.id}-{new_id()}{ext}"
    size = 0
    with open(folder / name, "wb") as fh:
        while chunk := await file.read(8 * 1024 * 1024):
            size += len(chunk)
            if size > AD_MAX_BYTES:
                fh.close()
                (folder / name).unlink(missing_ok=True)
                raise HTTPException(413, f"Ad files can be at most {AD_MAX_BYTES // (1024 * 1024)} MB")
            fh.write(chunk)
    old = a.media_file
    a.media_file = name
    a.updated_at = now()
    s.add(a)
    s.commit()
    s.refresh(a)
    if old and old != name:
        (folder / old).unlink(missing_ok=True)
    await hub.publish(a.map_id, "ad.updated", _ad_out(a))
    return _ad_out(a)


@router.get("/ads/{ad_id}/media")
def get_ad_media(ad_id: str, s: Session = Depends(get_session)):
    a = _ad_or_404(s, ad_id)
    path = _ad_dir(a.map_id) / (a.media_file or "")
    if not a.media_file or not path.is_file():
        raise HTTPException(404, "This ad has no file yet")
    media = AD_MEDIA.get(a.kind, {}).get(path.suffix.lower())
    # Immutable: a new upload gets a new file name (and media_url).
    return FileResponse(path, media_type=media, headers={"Cache-Control": "public, max-age=31536000, immutable"})


@router.post("/ads/{ad_id}/events")
async def ad_event(ad_id: str, body: AdEvent, s: Session = Depends(get_session)):
    """Count a view (looked at in AR) or a click (link or video opened)."""
    a = _ad_or_404(s, ad_id)
    if body.type == "view":
        a.views += 1
    elif body.type == "click":
        a.clicks += 1
    else:
        raise HTTPException(400, "type must be view or click")
    s.add(a)
    s.commit()
    s.refresh(a)
    await hub.publish(a.map_id, "ad.updated", _ad_out(a))
    return {"views": a.views, "clicks": a.clicks}


# ---------------------------------------------------------------- localization


@router.post("/maps/{map_id}/localize")
async def localize(
    map_id: str,
    image: UploadFile = File(...),
    fx: float = Form(...),
    fy: float = Form(...),
    cx: float = Form(...),
    cy: float = Form(...),
    width: int = Form(...),
    height: int = Form(...),
    provider: str = Form("multiset"),
    s: Session = Depends(get_session),
):
    m = _map_or_404(s, map_id)
    data = await image.read()
    if provider == "multiset":
        if not multiset.available():
            raise HTTPException(501, "MultiSet credentials are not configured on the server")
        if not m.multiset_map_code:
            raise HTTPException(400, "Set this map's MultiSet map code first")
        import anyio

        return await anyio.to_thread.run_sync(
            lambda: multiset.localize(data, fx, fy, cx, cy, width, height, m.multiset_map_code)
        )
    if provider == "vps":
        raise HTTPException(501, "The SpatialIQ VPS engine runs on the GPU worker, which is not deployed yet")
    raise HTTPException(400, "Unknown provider")


def _geometry_target(s: Session, map_id: str) -> tuple[Map, Path, list[float]]:
    m = _map_or_404(s, map_id)
    if not m.active_version:
        raise HTTPException(400, "The map has no processed version yet")
    vd = version_dir(m.id, m.active_version)
    stats = json.loads((vd / "stats.json").read_text()) if (vd / "stats.json").exists() else {}
    return m, vd / "mesh.glb", [f["y"] for f in stats.get("floors", [])]


@router.post("/maps/{map_id}/localize-geometry/warm")
async def warm_geometry(map_id: str, s: Session = Depends(get_session)):
    """Build the map's registration model ahead of the first fix (takes seconds for large maps)."""
    import anyio

    from .localization import geometric

    m, mesh, floors = _geometry_target(s, map_id)
    await anyio.to_thread.run_sync(lambda: geometric.map_model(mesh, (m.id, m.active_version), floors))
    return {"ok": True}


@router.post("/maps/{map_id}/localize-geometry")
async def localize_geometry(
    map_id: str,
    points: UploadFile = File(...),  # float32 little-endian x, y, z in the AR session's local-floor frame
    init: str = Form(""),  # JSON 16 numbers, column-major T_map_ar: track from the current fix
    near: str = Form(""),  # JSON [x, z, radius, ar_x, ar_z]: "I am about here" (map) and where I am (AR)
    yaw: str = Form(""),  # JSON [deg, tolerance]: expected AR -> map heading
    s: Session = Depends(get_session),
):
    """Geometric localization: match the phone's live depth cloud to the map mesh (no QR or VPS needed)."""
    import anyio

    from .localization import geometric

    m, mesh, floors = _geometry_target(s, map_id)
    raw = await points.read()
    if len(raw) % 12 or len(raw) > 12 * 80_000:
        raise HTTPException(400, "points must be float32 xyz triples (at most 80,000)")
    pts = np.frombuffer(raw, dtype="<f4").reshape(-1, 3)
    try:
        init_m = np.array(json.loads(init), dtype=float).reshape(4, 4).T if init else None
        near_t = tuple(float(v) for v in json.loads(near)) if near else None
        yaw_t = tuple(float(v) for v in json.loads(yaw)) if yaw else None
    except (ValueError, TypeError) as exc:
        raise HTTPException(400, f"Bad localization hint: {exc}")
    return await anyio.to_thread.run_sync(
        lambda: geometric.localize(mesh, (m.id, m.active_version), pts, init_m, floors, near_t, yaw_t)
    )


@router.post("/maps/{map_id}/localize-visual")
async def localize_visual(
    map_id: str,
    image: UploadFile = File(...),  # JPEG of the live camera frame
    intrinsics: str = Form(...),  # JSON [fx, fy, cx, cy] for that image
    camera: str = Form(...),  # JSON 16 numbers, column-major WebXR camera-to-AR pose when the frame was taken
    s: Session = Depends(get_session),
):
    """Visual localization (SpatialIQ VPS): match the frame to the scan's visual features -> T_map_ar."""
    import anyio
    import cv2

    from .localization import visual

    m = _map_or_404(s, map_id)
    path = version_dir(m.id, m.active_version) / visual.FEATURES_FILE
    if not m.active_version or not path.exists():
        raise HTTPException(400, "This map has no visual features (only phone scans record them; reprocess older scans)")
    try:
        fx, fy, cx, cy = (float(v) for v in json.loads(intrinsics))
        T_ar_cam = np.array(json.loads(camera), dtype=float).reshape(4, 4).T
    except (ValueError, TypeError) as exc:
        raise HTTPException(400, f"Bad intrinsics or camera pose: {exc}")
    raw = await image.read()
    img = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(400, "image must be a JPEG or PNG")
    rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    K = np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1]], dtype=float)
    return await anyio.to_thread.run_sync(lambda: visual.localize(path, (m.id, m.active_version), rgb, K, T_ar_cam))


# ---------------------------------------------------------------- live snaps (sync tests, detector training)


@router.get("/maps/{map_id}/snaps")
def list_snaps(map_id: str, s: Session = Depends(get_session)):
    _map_or_404(s, map_id)
    return {"snaps": snaps.list_snaps(map_id), "classes": snaps.CLASSES}


@router.post("/maps/{map_id}/snaps")
async def create_snap(
    map_id: str,
    image: UploadFile = File(...),  # JPEG of the AR camera image
    meta: str = Form(...),  # JSON: K [fx, fy, cx, cy], width, height, camera (16, column-major), T_map_ar, burst...
    depth: Optional[UploadFile] = File(None),  # float32 metres, meta.depth_size [w, h]
    cloud: Optional[UploadFile] = File(None),  # float32 xyz, AR frame
    s: Session = Depends(get_session),
):
    m = _map_or_404(s, map_id)
    try:
        info = json.loads(meta)
        assert len(info["K"]) == 4 and len(info["camera"]) == 16
    except (ValueError, KeyError, AssertionError, TypeError) as exc:
        raise HTTPException(400, f"Bad snap meta: {exc}")
    info = {k: info[k] for k in ("K", "width", "height", "camera", "T_map_ar", "localized_by", "confidence", "burst",
                                 "index", "note", "depth_size", "device", "t") if k in info}
    info["version"] = m.active_version
    raw = await image.read()
    if len(raw) > 8_000_000:
        raise HTTPException(413, "image too large")
    try:
        return snaps.save(map_id, new_id(), raw, info, await depth.read() if depth else None,
                          await cloud.read() if cloud else None)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


def _snap_or_404(map_id: str, snap_id: str) -> Path:
    try:
        return snaps.snap_dir(map_id, snap_id)
    except KeyError:
        raise HTTPException(404, "Snap not found")


@router.get("/maps/{map_id}/snaps/export.zip")
def export_snaps(map_id: str, all: bool = False, s: Session = Depends(get_session)):
    m = _map_or_404(s, map_id)
    data = snaps.export_yolo(map_id, reviewed_only=not all)
    return Response(data, media_type="application/zip",
                    headers={"Content-Disposition": f'attachment; filename="{m.name}_dataset.zip"'})


@router.get("/maps/{map_id}/snaps/{snap_id}/image.jpg")
def snap_image(map_id: str, snap_id: str):
    return FileResponse(_snap_or_404(map_id, snap_id) / "image.jpg", media_type="image/jpeg",
                        headers={"Cache-Control": "private, max-age=3600"})


@router.get("/maps/{map_id}/snaps/{snap_id}/labels")
def snap_labels(map_id: str, snap_id: str):
    return snaps.load_labels(_snap_or_404(map_id, snap_id))


@router.put("/maps/{map_id}/snaps/{snap_id}/labels")
def put_snap_labels(map_id: str, snap_id: str, body: list[dict]):
    d = _snap_or_404(map_id, snap_id)
    labels = snaps.clean_labels(body)
    (d / "labels.json").write_text(json.dumps(labels))
    return labels


@router.delete("/maps/{map_id}/snaps/{snap_id}")
def delete_snap(map_id: str, snap_id: str):
    _snap_or_404(map_id, snap_id)
    snaps.delete(map_id, snap_id)
    return {"ok": True}


@router.post("/maps/{map_id}/snaps/{snap_id}/test")
async def test_snap(map_id: str, snap_id: str, s: Session = Depends(get_session)):
    """Run visual and geometric localization on the snap and report time and error (vs the phone's fix then)."""
    import anyio

    from .localization import bench, visual

    d = _snap_or_404(map_id, snap_id)
    m, mesh, floors = _geometry_target(s, map_id)
    vd = version_dir(m.id, m.active_version)
    r = await anyio.to_thread.run_sync(lambda: bench.run(d, vd / visual.FEATURES_FILE, mesh, (m.id, m.active_version), floors))
    (d / "test.json").write_text(json.dumps(r))
    return r


# ---------------------------------------------------------------- live sync


@router.websocket("/maps/{map_id}/ws")
async def map_ws(ws: WebSocket, map_id: str):
    await hub.connect(map_id, ws)
    try:
        while True:
            msg = await ws.receive_text()
            # Relay presence (live AR positions) to the other clients on this map.
            try:
                payload = json.loads(msg)
            except ValueError:
                continue
            if payload.get("event") == "presence":
                await hub.publish(map_id, "presence", payload.get("data", {}))
    except WebSocketDisconnect:
        hub.disconnect(map_id, ws)
