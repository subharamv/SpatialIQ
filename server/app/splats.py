"""Gaussian splats for a map, shown in the editor next to the mesh.

Two ways to get one, both optional:
  - Train it from the map's phone scan (the colour frames and drift-corrected camera poses the scan already has)
    with OpenSplat. CPU on any PC (slow); the same job uses an NVIDIA GPU when the image is built with CUDA and
    the container can see a GPU (docker-compose.gpu.yml).
  - Import one made elsewhere (Polycam, Luma, Scaniverse, KIRI...): .ply, .splat, .spz or .ksplat, then align it.

A map has at most one splat, in data/maps/<id>/splat/ with meta.json: the file to show, its 4x4 transform into
the map frame (row-major) and the map placement at that time. Moving the map later applies the change on top,
so the splat stays aligned without retraining.
"""

from __future__ import annotations

import json
import os
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time
import traceback
from pathlib import Path

import numpy as np
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlmodel import Session, select

from . import config
from .db import get_session, session_scope
from .events import hub
from .models import Job, Map, MapVersion, now
from .pipeline.geometry import placement_matrix
from .pipeline.run import version_dir

router = APIRouter(prefix="/api")

TRAINER = Path(os.environ.get("CLOVEAR_SPLAT_BIN", "/opt/opensplat/opensplat"))
IMPORT_EXT = {".ply", ".splat", ".spz", ".ksplat"}
MAX_IMPORT_BYTES = 2 * 1024**3
POSES_FILE = "camera_poses.json"  # written by sources.from_capture

# Quality presets per device. Phone scans are 360x640 colour frames, so max_side rarely binds on them; it matters
# for higher-resolution captures. est_min is a rough guide for a ~300-frame scan; on CPU it was measured on a
# Ryzen 7 7735HS (about 1 s per step, slower as Gaussians are added). GPU figures are typical, not measured here.
PRESETS = {
    "fast": {"label": "Fast", "cpu": dict(iters=2000, frames=150, max_side=720, max_gaussians=300_000, est_min=40),
             "gpu": dict(iters=7000, frames=300, max_side=1280, max_gaussians=1_000_000, est_min=5)},
    "balanced": {"label": "Balanced", "cpu": dict(iters=5000, frames=250, max_side=960, max_gaussians=500_000, est_min=120),
                 "gpu": dict(iters=15000, frames=500, max_side=1600, max_gaussians=2_000_000, est_min=12)},
    "best": {"label": "Best", "cpu": dict(iters=12000, frames=400, max_side=1280, max_gaussians=800_000, est_min=330),
             "gpu": dict(iters=30000, frames=800, max_side=1920, max_gaussians=3_000_000, est_min=30)},
}

_queue: "queue.Queue[tuple[str, str]]" = queue.Queue()
_started = False
_running: dict[str, subprocess.Popen] = {}  # job id -> trainer process (for cancel)
_cancelled: set[str] = set()


# ---------------------------------------------------------------- trainer and storage


def trainer_info() -> dict:
    installed = TRAINER.is_file() and os.access(TRAINER, os.X_OK)
    cuda_build = installed and any((TRAINER.parent / "lib").glob("libtorch_cuda*.so*"))
    # Docker exposes an NVIDIA GPU as /dev/nvidia* on Linux, /dev/dxg under Docker Desktop (WSL 2).
    gpu_visible = Path("/dev/nvidiactl").exists() or Path("/dev/dxg").exists()
    return {"installed": installed, "build": "cuda" if cuda_build else "cpu", "device": "gpu" if cuda_build and gpu_visible else "cpu"}


def splat_dir(map_id: str) -> Path:
    return config.MAPS_DIR / map_id / "splat"


def read_meta(map_id: str) -> dict | None:
    p = splat_dir(map_id) / "meta.json"
    try:
        return json.loads(p.read_text()) if p.exists() else None
    except ValueError:
        return None


def _write_meta(map_id: str, meta: dict) -> None:
    d = splat_dir(map_id)
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / "meta.json.tmp"
    tmp.write_text(json.dumps(meta, indent=2))
    tmp.replace(d / "meta.json")


def display_matrix(meta: dict, current_placement: dict) -> list[float]:
    """Splat -> map frame now: the stored transform, plus any map move since it was stored."""
    m = np.array(meta.get("matrix") or np.eye(4).reshape(-1), dtype=float).reshape(4, 4)
    delta = placement_matrix(current_placement) @ np.linalg.inv(placement_matrix(meta.get("placement") or {}))
    return (delta @ m).reshape(-1).round(9).tolist()


# ---------------------------------------------------------------- PLY -> .splat (compact display format)

_PLY_TYPES = {"float": "<f4", "float32": "<f4", "double": "<f8", "uchar": "u1", "uint8": "u1", "int": "<i4", "uint": "<u4",
              "short": "<i2", "ushort": "<u2", "char": "i1"}


def read_gaussian_ply(path: Path) -> np.ndarray:
    """Binary little-endian 3DGS PLY (x y z, f_dc_*, opacity, scale_*, rot_*) as a structured array."""
    with open(path, "rb") as fh:
        if fh.readline().strip() != b"ply":
            raise ValueError("not a PLY file")
        fmt, count, props = None, 0, []
        while True:
            line = fh.readline().decode("ascii", "replace").strip()
            if line.startswith("format"):
                fmt = line.split()[1]
            elif line.startswith("element vertex"):
                count = int(line.split()[2])
            elif line.startswith("property"):
                _, t, name = line.split()[:3]
                props.append((name, _PLY_TYPES[t]))
            elif line == "end_header":
                break
        if fmt != "binary_little_endian":
            raise ValueError(f"unsupported PLY format {fmt}")
        return np.fromfile(fh, dtype=np.dtype(props), count=count)


def ply_to_splat(src: Path, dst: Path) -> int:
    """32 bytes per Gaussian (position, scale, RGBA, rotation), most visible first. View-dependent colour
    (higher SH bands) is dropped: about 8x smaller than the PLY and loads fast in the browser."""
    v = read_gaussian_ply(src)
    xyz = np.stack([v["x"], v["y"], v["z"]], 1).astype(np.float32)
    scale = np.exp(np.stack([v["scale_0"], v["scale_1"], v["scale_2"]], 1)).astype(np.float32)
    sh_c0 = 0.28209479177387814
    rgb = 0.5 + sh_c0 * np.stack([v["f_dc_0"], v["f_dc_1"], v["f_dc_2"]], 1)
    alpha = 1.0 / (1.0 + np.exp(-v["opacity"]))
    rgba = np.clip(np.concatenate([rgb, alpha[:, None]], 1) * 255, 0, 255).astype(np.uint8)
    q = np.stack([v["rot_0"], v["rot_1"], v["rot_2"], v["rot_3"]], 1)  # w, x, y, z
    q /= np.linalg.norm(q, axis=1, keepdims=True) + 1e-12
    rot = np.clip(q * 128 + 128, 0, 255).astype(np.uint8)
    keep = np.isfinite(xyz).all(1) & np.isfinite(scale).all(1) & (alpha > 1 / 255)
    order = np.argsort(-(scale.prod(1) * alpha)[keep])
    rec = np.empty(int(keep.sum()), dtype=[("p", "<f4", 3), ("s", "<f4", 3), ("c", "u1", 4), ("r", "u1", 4)])
    rec["p"], rec["s"], rec["c"], rec["r"] = xyz[keep][order], scale[keep][order], rgba[keep][order], rot[keep][order]
    rec.tofile(dst)
    return len(rec)


# ---------------------------------------------------------------- training data from a phone scan


def _write_points_ply(path: Path, pts: np.ndarray, cols: np.ndarray) -> None:
    rec = np.empty(len(pts), dtype=[("p", "<f4", 3), ("c", "u1", 3)])
    rec["p"], rec["c"] = pts, cols
    header = ("ply\nformat binary_little_endian 1.0\n"
              f"element vertex {len(pts)}\nproperty float x\nproperty float y\nproperty float z\n"
              "property uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n")
    with open(path, "wb") as fh:
        fh.write(header.encode("ascii"))
        rec.tofile(fh)


def _sharpness(img: np.ndarray) -> float:
    import cv2

    g = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)
    g = cv2.resize(g, (g.shape[1] // 2, g.shape[0] // 2))
    return float(cv2.Laplacian(g, cv2.CV_64F).var())


def build_dataset(map_id: str, version: int, stats: dict, source_file: str, work: Path, cfg: dict, progress) -> dict:
    """nerfstudio folder for OpenSplat, in the version's map frame: transforms.json, images/, points.ply."""
    from PIL import Image

    from .pipeline import sources

    out = version_dir(map_id, version)
    src = sources.unpack_source(out / "source" / source_file, work / "src", None, None)
    if src.name != "capture.json":
        raise ValueError("This map was not scanned with the SpatialIQ phone app, so there are no camera photos to "
                         "train a splat from. Import a splat made with another app instead.")
    root = src.parent
    frames = json.loads(src.read_text())["frames"]
    gl_to_cv = np.diag([1.0, -1.0, -1.0, 1.0])

    # Drift-corrected poses from processing when available (sharper splats); raw phone poses otherwise.
    poses: dict[str, np.ndarray] = {}
    pose_file = out / POSES_FILE
    if pose_file.exists():
        poses = {f["rgb"]: np.array(f["T"], dtype=float) for f in json.loads(pose_file.read_text())["frames"]}
    corrected = bool(poses)
    if not poses:
        poses = {fr["rgb"]: np.array(fr["pose"], dtype=float).reshape(4, 4).T @ gl_to_cv for fr in frames}
    cands = [fr for fr in frames if fr["rgb"] in poses and (root / fr["rgb"]).exists()]
    if len(cands) < 10:
        raise ValueError("The scan has too few usable camera frames to train a splat.")

    # Spread the frames over the whole walk and take the sharpest one in each stretch (motion blur hurts splats).
    progress(0.02, "Choosing the sharpest frames")
    n = min(cfg["frames"], len(cands))
    picked = []
    for bucket in np.array_split(np.arange(len(cands)), n):
        best = max(bucket, key=lambda i: _sharpness(np.asarray(Image.open(root / cands[i]["rgb"]).convert("RGB"))))
        picked.append(cands[best])

    # Starting points: the scan's point cloud (already in the map frame), coloured from the photos below.
    import open3d as o3d

    pcd = o3d.io.read_point_cloud(str(out / "pointcloud.pcd"))
    pts = np.asarray(pcd.points, dtype=np.float32)
    if not len(pts):
        raise ValueError("The scan has no point cloud to start the splat from. Reprocess the map first.")
    if len(pts) > 250_000:
        pts = pts[np.random.default_rng(0).choice(len(pts), 250_000, replace=False)]
    # Black starting colours never train (the renderer clamps colour at 0, so they get no gradient), and the
    # scan's cloud often has none: take each point's colour from the nearest photo that sees it.
    cols = np.full((len(pts), 3), 128, np.uint8)
    best_depth = np.full(len(pts), np.inf)

    placement = placement_matrix(stats.get("placement") or {})
    ns = work / "ns"
    (ns / "images").mkdir(parents=True)
    tframes = []
    for k, fr in enumerate(picked):
        img = Image.open(root / fr["rgb"]).convert("RGB")
        w0, h0 = img.size
        f = min(1.0, cfg["max_side"] / max(w0, h0))
        if f < 1.0:
            img = img.resize((round(w0 * f), round(h0 * f)), Image.LANCZOS)
        w, h = img.size
        name = f"images/{k:05d}.jpg"
        img.save(ns / name, quality=95)
        # Intrinsics are given at depth resolution: scale to this image.
        sx, sy = w / fr["depthWidth"], h / fr["depthHeight"]
        c2w_cv = placement @ poses[fr["rgb"]]
        c2w = c2w_cv @ gl_to_cv  # OpenCV -> OpenGL camera axes, as nerfstudio expects
        fx, fy, cx, cy = fr["fx"] * sx, fr["fy"] * sy, fr["cx"] * sx, fr["cy"] * sy
        tframes.append({"file_path": name, "w": w, "h": h, "fl_x": fx, "fl_y": fy, "cx": cx, "cy": cy,
                        "transform_matrix": c2w.tolist()})
        # Colour the points this camera sees closer than any camera before.
        w2c = np.linalg.inv(c2w_cv)
        pc = pts @ w2c[:3, :3].T + w2c[:3, 3]
        z = pc[:, 2]
        with np.errstate(divide="ignore", invalid="ignore"):
            u, v = fx * pc[:, 0] / z + cx, fy * pc[:, 1] / z + cy
        sel = (z > 0.1) & (z < best_depth) & (u >= 0) & (u < w - 1) & (v >= 0) & (v < h - 1)
        if sel.any():
            px = np.asarray(img)
            cols[sel] = px[v[sel].astype(int), u[sel].astype(int)]
            best_depth[sel] = z[sel]
        if k % 20 == 0:
            progress(0.03 + 0.04 * k / len(picked), f"Preparing frames ({k}/{len(picked)})")

    _write_points_ply(ns / "points.ply", pts, cols)
    (ns / "transforms.json").write_text(json.dumps({"camera_model": "OPENCV", "frames": tframes, "ply_file_path": "points.ply"}))
    return {"frames": len(picked), "of": len(cands), "corrected_poses": corrected, "points": int(len(pts)),
            "points_coloured": int(np.isfinite(best_depth).sum())}


# ---------------------------------------------------------------- worker


def _publish(job: Job) -> None:
    hub.publish_threadsafe(job.map_id, "splat", {"job": job.model_dump()})


def _update(job_id: str, **fields) -> None:
    with session_scope() as s:
        job = s.get(Job, job_id)
        for k, v in fields.items():
            setattr(job, k, v)
        s.add(job)
        s.commit()
        s.refresh(job)
        _publish(job)


def start_worker() -> None:
    """Splat training runs on its own thread: an hours-long CPU run never holds up scan processing."""
    global _started
    if _started:
        return
    _started = True
    with session_scope() as s:  # a restart stops training; say so instead of silently starting hours of work again
        for job in s.exec(select(Job).where(Job.kind == "splat", Job.status.in_(["queued", "running"]))).all():
            job.status, job.message, job.finished_at = "failed", "Stopped by a server restart. Start it again.", now()
            s.add(job)
        s.commit()
    threading.Thread(target=_loop, name="clovear-splat", daemon=True).start()


def _loop() -> None:
    while True:
        job_id, preset = _queue.get()
        try:
            _train(job_id, preset)
        except Exception:
            traceback.print_exc()


_STEP = re.compile(r"Step (\d+): [\d.eE+-]+ \[(\d+)%\]")


def _train(job_id: str, preset: str) -> None:
    if job_id in _cancelled:
        _update(job_id, status="failed", message="Cancelled", finished_at=now())
        return
    with session_scope() as s:
        job = s.get(Job, job_id)
        m = s.get(Map, job.map_id)
        mv = s.exec(select(MapVersion).where(MapVersion.map_id == m.id, MapVersion.version == job.version)).one()
        map_id, version, source_file = m.id, job.version, mv.source_file
        stats = json.loads(mv.stats_json or "{}")
    info = trainer_info()
    cfg = PRESETS[preset][info["device"]]
    started = time.time()
    config.WORK_ROOT.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix=f"{map_id}-splat-", dir=config.WORK_ROOT))

    def progress(p: float, msg: str) -> None:
        _update(job_id, status="running", progress=round(p, 3), message=msg)

    try:
        progress(0.01, "Unpacking the scan")
        data = build_dataset(map_id, version, stats, source_file, work, cfg, progress)
        out_ply = work / "splat.ply"
        cmd = [str(TRAINER), str(work / "ns"), "-o", str(out_ply), "-n", str(cfg["iters"]),
               "--max-gaussians", str(cfg["max_gaussians"])]
        if info["device"] == "cpu":
            cmd.append("--cpu")
        env = {**os.environ, "LD_LIBRARY_PATH": f"{TRAINER.parent / 'lib'}:{os.environ.get('LD_LIBRARY_PATH', '')}"}
        if info["device"] == "cpu":  # leave two cores so the server and processing stay responsive for hours of training
            env["OMP_NUM_THREADS"] = str(max(1, (os.cpu_count() or 4) - 2))
        device = "GPU" if info["device"] == "gpu" else "CPU"
        progress(0.08, f"Training on the {device} ({cfg['iters']} steps)")
        proc = subprocess.Popen(cmd, cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        _running[job_id] = proc
        tail: list[str] = []
        last = 0.0
        for line in proc.stdout:  # type: ignore[union-attr]
            tail = (tail + [line.rstrip()])[-20:]
            hit = _STEP.search(line)
            if hit:
                step = int(hit.group(1))
                p = 0.08 + 0.87 * step / cfg["iters"]
                if p - last >= 0.005:
                    last = p
                    elapsed = time.time() - started
                    left = elapsed / max(step, 1) * (cfg["iters"] - step) / 60
                    progress(p, f"Training on the {device}: step {step} of {cfg['iters']} (about {max(1, round(left))} min left)")
        code = proc.wait()
        _running.pop(job_id, None)
        if job_id in _cancelled:
            raise RuntimeError("Cancelled")
        if code != 0 or not out_ply.exists():
            detail = next((t for t in reversed(tail) if t.strip()), f"exit code {code}")
            raise RuntimeError(f"OpenSplat failed: {detail}")

        progress(0.96, "Packing the splat for the viewer")
        d = splat_dir(map_id)
        d.mkdir(parents=True, exist_ok=True)
        for old in d.glob("*"):
            if old.is_file() and old.name != "meta.json":
                old.unlink()
        shutil.move(str(out_ply), d / "splat.ply")
        count = ply_to_splat(d / "splat.ply", d / "splat.splat")
        _write_meta(map_id, {
            "source": "trained", "file": "splat.splat", "format": "splat", "download": "splat.ply", "count": count,
            "matrix": np.eye(4).reshape(-1).tolist(), "placement": stats.get("placement") or {},
            "version": version, "preset": preset, "device": info["device"], "iterations": cfg["iters"], **data,
            "seconds": round(time.time() - started), "updated": time.time(),
        })
        _update(job_id, status="done", progress=1.0, message=f"Ready: {count:,} Gaussians", finished_at=now())
    except Exception as exc:
        _running.pop(job_id, None)
        msg = "Cancelled" if job_id in _cancelled else (str(exc) or exc.__class__.__name__)
        _update(job_id, status="failed", progress=0.0, message=msg, finished_at=now())
    finally:
        _cancelled.discard(job_id)
        shutil.rmtree(work, ignore_errors=True)


# ---------------------------------------------------------------- API


def _map(s: Session, map_id: str) -> Map:
    m = s.get(Map, map_id)
    if not m:
        raise HTTPException(404, "Map not found")
    return m


def _latest_job(s: Session, map_id: str) -> Job | None:
    return s.exec(select(Job).where(Job.map_id == map_id, Job.kind == "splat").order_by(Job.created_at.desc())).first()


def _trainable(s: Session, m: Map) -> tuple[bool, str]:
    if not m.active_version:
        return False, "Process the map first."
    mv = s.exec(select(MapVersion).where(MapVersion.map_id == m.id, MapVersion.version == m.active_version)).one()
    stats = json.loads(mv.stats_json or "{}")
    if stats.get("frames") is None or (mv.source_file or "").endswith("merge.json"):
        return False, "Training needs a scan made with the SpatialIQ phone app (it uses the scan's photos). Import a splat instead."
    return True, ""


def _status(s: Session, m: Map) -> dict:
    info = trainer_info()
    ok, why = _trainable(s, m)
    meta = read_meta(m.id)
    job = _latest_job(s, m.id)
    return {
        "trainer": info,
        "trainable": ok and info["installed"],
        "reason": why if not ok else ("" if info["installed"] else "The splat trainer is not installed in this server image "
                                      "(build with WITH_SPLAT=true). You can still import a splat."),
        "presets": {k: {"label": p["label"], **{f: p[info["device"]][f] for f in ("iters", "frames", "est_min")}} for k, p in PRESETS.items()},
        "job": job.model_dump() if job else None,
        "splat": {**meta, "display_matrix": display_matrix(meta, json.loads(m.placement_json or "{}"))} if meta else None,
    }


@router.get("/maps/{map_id}/splat")
def get_splat(map_id: str, s: Session = Depends(get_session)):
    return _status(s, _map(s, map_id))


class TrainIn(BaseModel):
    preset: str = "balanced"


@router.post("/maps/{map_id}/splat/train")
def train_splat(map_id: str, body: TrainIn, s: Session = Depends(get_session)):
    m = _map(s, map_id)
    if body.preset not in PRESETS:
        raise HTTPException(400, f"preset must be one of {sorted(PRESETS)}")
    ok, why = _trainable(s, m)
    if not ok:
        raise HTTPException(400, why)
    if not trainer_info()["installed"]:
        raise HTTPException(400, "The splat trainer is not installed in this server image (build with WITH_SPLAT=true).")
    last = _latest_job(s, m.id)
    if last and last.status in ("queued", "running"):
        raise HTTPException(409, "A splat is already being trained for this map.")
    job = Job(map_id=m.id, version=m.active_version, kind="splat", message="Waiting to start")
    s.add(job)
    s.commit()
    s.refresh(job)
    _publish(job)
    _queue.put((job.id, body.preset))
    return _status(s, m)


@router.post("/maps/{map_id}/splat/cancel")
def cancel_splat(map_id: str, s: Session = Depends(get_session)):
    m = _map(s, map_id)
    job = _latest_job(s, m.id)
    if not job or job.status not in ("queued", "running"):
        raise HTTPException(400, "Nothing to cancel.")
    _cancelled.add(job.id)
    proc = _running.get(job.id)
    if proc and proc.poll() is None:
        proc.terminate()
    if job.status == "queued":  # the worker skips it when it gets there
        _update(job.id, status="failed", message="Cancelled", finished_at=now())
    s.refresh(m)
    return _status(s, m)


@router.post("/maps/{map_id}/splat/import")
def import_splat(map_id: str, file: UploadFile = File(...), s: Session = Depends(get_session)):
    m = _map(s, map_id)
    ext = Path(file.filename or "").suffix.lower()
    if ext not in IMPORT_EXT:
        raise HTTPException(400, f"Use a {', '.join(sorted(IMPORT_EXT))} file.")
    d = splat_dir(m.id)
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / f"upload{ext}.part"
    size = 0
    with open(tmp, "wb") as fh:
        while chunk := file.file.read(8 * 1024 * 1024):
            size += len(chunk)
            if size > MAX_IMPORT_BYTES:
                fh.close()
                tmp.unlink(missing_ok=True)
                raise HTTPException(413, "The file is larger than 2 GB.")
            fh.write(chunk)
    with open(tmp, "rb") as fh:
        head = fh.read(4)
    if ext == ".ply" and head[:3] != b"ply":
        tmp.unlink(missing_ok=True)
        raise HTTPException(400, "This is not a PLY file.")
    for old in d.glob("*"):
        if old.is_file() and old.name not in ("meta.json", tmp.name):
            old.unlink()
    tmp.replace(d / f"import{ext}")
    _write_meta(m.id, {
        "source": "imported", "file": f"import{ext}", "format": ext[1:], "download": f"import{ext}",
        "original_name": Path(file.filename or "").name, "bytes": size,
        "matrix": np.eye(4).reshape(-1).tolist(), "placement": json.loads(m.placement_json or "{}"), "updated": time.time(),
    })
    return _status(s, m)


class TransformIn(BaseModel):
    matrix: list[float]  # 16 values, row-major, splat -> map frame as it is now


@router.put("/maps/{map_id}/splat/transform")
def set_transform(map_id: str, body: TransformIn, s: Session = Depends(get_session)):
    m = _map(s, map_id)
    meta = read_meta(m.id)
    if not meta:
        raise HTTPException(404, "This map has no splat.")
    if len(body.matrix) != 16 or not np.isfinite(body.matrix).all():
        raise HTTPException(400, "matrix must be 16 numbers")
    meta.update(matrix=body.matrix, placement=json.loads(m.placement_json or "{}"), aligned=time.time())
    _write_meta(m.id, meta)
    return _status(s, m)


@router.delete("/maps/{map_id}/splat")
def delete_splat(map_id: str, s: Session = Depends(get_session)):
    m = _map(s, map_id)
    shutil.rmtree(splat_dir(m.id), ignore_errors=True)
    return _status(s, m)


@router.get("/maps/{map_id}/splat/file/{name}")
def splat_file(map_id: str, name: str, s: Session = Depends(get_session)):
    m = _map(s, map_id)
    if not re.fullmatch(r"(splat|import)\.(ply|splat|spz|ksplat)", name):
        raise HTTPException(404, "Unknown file")
    path = splat_dir(m.id) / name
    if not path.exists():
        raise HTTPException(404, "No such file")
    return FileResponse(path, media_type="application/octet-stream",
                        headers={"Cache-Control": "private, max-age=60", "Content-Disposition": f'inline; filename="{m.name}_{name}"'})
