"""Processing job: source -> mesh.glb -> floors, floor plans, navmesh, stats."""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Callable

import numpy as np
import trimesh

from .. import config
from . import exports, geometry, sources

Progress = Callable[[float, str], None]


def version_dir(map_id: str, version: int) -> Path:
    return config.MAPS_DIR / map_id / f"v{version}"


def build_navmesh(vertices, faces, out_dir: Path) -> dict:
    v, f = geometry.decimate_for_navigation(vertices, faces)
    geom = out_dir / "nav_geometry.bin"
    geometry.write_nav_geometry(v, f, geom)
    proc = subprocess.run(
        [config.NODE_BIN, str(config.NAVMESH_TOOL), str(geom), str(out_dir)],
        capture_output=True,
        text=True,
        timeout=1800,
    )
    geom.unlink(missing_ok=True)
    last = (proc.stdout.strip().splitlines() or [""])[-1]
    if proc.returncode != 0:
        raise RuntimeError(f"Navmesh build failed: {proc.stderr.strip() or last}")
    return json.loads(last)


def _brush_shape(points: list, radius: float, y: float) -> list[list[np.ndarray]]:
    """Triangles covering a brush stroke on the plane at height y: a disc at every point and a band
    between consecutive points. Overlaps are harmless: Recast voxelizes the triangles."""
    tris: list[list[np.ndarray]] = []
    seg = 16
    pts = [np.array([float(p[0]), y, float(p[1])]) for p in points]
    for c in pts:
        ring = [c + radius * np.array([np.cos(a), 0, np.sin(a)]) for a in np.linspace(0, 2 * np.pi, seg, endpoint=False)]
        tris += [[c, ring[i], ring[(i + 1) % seg]] for i in range(seg)]
    for a, b in zip(pts, pts[1:]):
        d = b - a
        n = np.linalg.norm(d)
        if n < 1e-6:
            continue
        side = np.array([-d[2], 0, d[0]]) / n * radius
        tris += [[a + side, a - side, b - side], [a + side, b - side, b + side]]
    return tris


def nav_edit_geometry(edits: list[dict] | None) -> tuple[np.ndarray, np.ndarray]:
    """Extra navmesh input from the floor brush (map frame).
    "floor": walkable surface (upward faces) that fills holes in a scanned floor.
    "block": a low ceiling (downward faces, 1 m above the floor): too low for the agent, so the area
    under it is not walkable, and its own faces never count as floor."""
    verts: list[np.ndarray] = []
    for e in edits or []:
        if len(e.get("points") or []) == 0:
            continue
        r = max(0.05, float(e.get("radius", 0.5)))
        block = e.get("mode") == "block"
        y = float(e.get("y", 0)) + (1.0 if block else 0.0)
        for t in _brush_shape(e["points"], r, y):
            up = np.cross(t[1] - t[0], t[2] - t[0])[1] > 0
            verts += t if up != block else [t[0], t[2], t[1]]
    if not verts:
        return np.zeros((0, 3)), np.zeros((0, 3), dtype=np.int64)
    v = np.array(verts, dtype=float)
    return v, np.arange(len(v), dtype=np.int64).reshape(-1, 3)


def _with_edits(vertices, faces, edits):
    ev, ef = nav_edit_geometry(edits)
    if not len(ef):
        return vertices, faces
    return np.vstack([vertices, ev]), np.vstack([faces, ef + len(vertices)])


def rebuild_navmesh(map_id: str, version: int, progress: Progress, nav_edits: list[dict] | None = None, **_) -> dict:
    """Rebuild only the navmesh of a processed version (after painting the floor), in place."""
    out = version_dir(map_id, version)
    started = time.time()
    progress(0.1, "Loading mesh")
    mesh = geometry.load_trimesh(out / "mesh.glb")
    progress(0.4, "Building navmesh")
    v, f = _with_edits(np.asarray(mesh.vertices), np.asarray(mesh.faces), nav_edits)
    nav = build_navmesh(v, f, out)
    stats = json.loads((out / "stats.json").read_text())
    stats["navmesh"] = {**nav, "edits": len(nav_edits or []), "rev": int(time.time() * 1000)}
    stats["navmesh_s"] = round(time.time() - started, 1)
    (out / "stats.json").write_text(json.dumps(stats, indent=2))
    progress(1.0, "Ready")
    return stats


def process(map_id: str, version: int, source_type: str, source_file: str, up_axis: str, scale: float, progress: Progress,
            placement: dict | None = None, nav_edits: list[dict] | None = None, mesh_edits: list[dict] | None = None,
            mesh_compression: str = "auto") -> dict:
    out = version_dir(map_id, version)
    # Scratch space on the worker's own disk (much faster than a host-mounted data folder).
    config.WORK_ROOT.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=f"{map_id}-v{version}-", dir=config.WORK_ROOT))
    started = time.time()
    try:
        return _process(map_id, version, source_type, source_file, up_axis, scale, progress, out, work, started, placement, nav_edits, mesh_edits,
                        mesh_compression)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _process(map_id, version, source_type, source_file, up_axis, scale, progress, out: Path, work: Path, started: float,
             placement: dict | None = None, nav_edits: list[dict] | None = None, mesh_edits: list[dict] | None = None,
             mesh_compression: str = "auto") -> dict:
    src = sources.unpack_source(out / "source" / source_file, work, source_type, progress)
    ext = src.suffix.lower()

    if src.name == "merge.json":
        res = sources.from_merge(src, out, progress)
    elif src.name == "capture.json":
        res = sources.from_capture(src, out, progress)
    elif source_type == "e57" or ext == ".e57":
        res = sources.from_e57(src, out, up_axis, scale, progress)
    elif source_type == "video360" or ext in sources.VIDEO_EXT:
        res = sources.from_video360(src, out, scale_height=1.8, progress=progress)
    elif source_type == "pointcloud" or ext in {".pcd", ".xyz", ".xyzn", ".xyzrgb", ".pts"}:
        res = sources.from_pointcloud(src, out, up_axis, scale, progress)
    elif ext in {".usdz", ".usdc", ".usda", ".usd"}:
        res = sources.from_usd(src, out, up_axis, scale, progress)
    elif ext in sources.MESH_EXT:
        res = sources.from_mesh(src, out, up_axis, scale, progress)
    else:
        raise ValueError(f"Unsupported file type: {ext}")

    if not geometry.is_identity_placement(placement):
        progress(0.68, "Applying position")
        m = geometry.placement_matrix(placement)
        res.vertices = trimesh.transform_points(res.vertices, m)
        # Parent node instead of a trimesh re-export, which zeroes Draco-compressed geometry.
        geometry.transform_glb(out / "mesh.glb", out / "mesh.glb", m)
        feats = out / "features.npz"
        if feats.exists():  # visual features move with the map
            from ..localization.visual import transform_feature_db

            transform_feature_db(feats, m)
        exports.apply_placement(out, m)  # textured_mesh.glb / .usdz / pointcloud.pcd follow the map
        from .objects import OBJECTS_FILE, transform_objects

        transform_objects(out / OBJECTS_FILE, m)  # detected objects too
        traj = out / "trajectory.json"
        if traj.exists():
            t = json.loads(traj.read_text())
            sources.write_trajectory(traj, trimesh.transform_points(t["points"], m), t["t"])
        res.info["placement"] = placement

    if mesh_edits:
        progress(0.69, "Applying model edits (chop, eraser)")
        res.info["mesh_edits"] = {"count": len(mesh_edits), **geometry.edit_glb(out / "mesh.glb", out / "mesh.glb", mesh_edits)}
        edited = geometry.load_trimesh(out / "mesh.glb")
        res.vertices, res.faces = np.asarray(edited.vertices), np.asarray(edited.faces)

    progress(0.7, "Detecting floor levels")
    floors = geometry.floor_levels(res.vertices, res.faces)

    progress(0.75, "Rendering floor plans")
    plans = []
    for fl in floors:
        plans.append({"level": fl["level"], **geometry.render_floorplan(res.vertices, res.faces, fl["y"], out / f"floorplan_{fl['level']}.png")})

    progress(0.82, "Building navmesh")
    try:
        nav = build_navmesh(*_with_edits(res.vertices, res.faces, nav_edits), out)
    except RuntimeError as exc:
        # Usually no walkable floor in the scan (one wall scanned, floor barely captured). Keep the map usable:
        # the model, POIs, QR codes and AR sync work; routes need a floor (Floor tool, or rescan more floor).
        detail = str(exc).removeprefix("Navmesh build failed: ")
        try:
            detail = json.loads(detail).get("error", detail)  # the tool reports {"ok": false, "error": ...}
        except (ValueError, AttributeError):
            pass
        nav = {"ok": False, "error": detail}
        for name in ("navmesh.bin", "navmesh.json"):
            (out / name).unlink(missing_ok=True)
    nav["edits"] = len(nav_edits or [])

    # Last step: compress the display meshes (geometry for floors and navmesh was taken above).
    # auto: uploads keep their own compression (byte for byte when untouched), generated meshes use Draco.
    target = mesh_compression
    if target == "auto":
        target = res.info.get("source_compression") or "draco"
    progress(0.95, f"Compressing mesh ({target})")
    res.info["mesh_compression"] = {
        name: geometry.compress_glb(out / name, target)
        for name in ("mesh.glb", "textured_mesh.glb") if (out / name).exists()
    }

    stats = {
        "source_type": source_type,
        "source_file": source_file,
        **res.info,
        "triangles": int(len(res.faces)),
        "bounds": geometry.bounds(res.vertices),
        "floors": floors,
        "floorplans": plans,
        "navmesh": nav,
        "processing_s": round(time.time() - started, 1),
        "files": sorted(p.name for p in out.iterdir() if p.is_file()),
    }
    (out / "stats.json").write_text(json.dumps(stats, indent=2))
    progress(1.0, "Ready")
    return stats
