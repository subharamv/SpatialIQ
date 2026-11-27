"""Visual localization (SpatialIQ VPS): match one live camera frame to visual features recorded in a scan.

Build (while a phone scan is processed): keyframes are picked along the drift-corrected camera path;
ORB corners are found across the whole image (a grid keeps them spread over walls, furniture, ceiling
beams, light fittings and signs instead of bunching on one poster) and lifted to 3D with the scan's own
depth. Corners on depth edges are dropped, their depth is not reliable. Stored as features.npz in the
map frame (descriptors, 3D points, keyframe poses).

Localize: ORB on the live frame -> nearest descriptors (FLANN LSH) with a ratio test -> PnP + RANSAC ->
camera pose in the map. With the phone's AR camera pose this gives T_map_ar, levelled to gravity (both
frames are +Y up). A tilted result means a wrong match and is rejected. The client decides when to trust
it by comparing several frames over a few seconds (web/src/ar/visualLocalizer.ts).
"""

from __future__ import annotations

import math
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable

import numpy as np

from .geometric import level

Progress = Callable[[float, str], None]

FEATURES_FILE = "features.npz"
ORB_FEATURES = 4000  # detected per keyframe before spreading over the grid
GRID = (8, 6)  # cells across x, y; each keeps its strongest corners
PER_CELL = 45
KEY_MOVE_M = 0.25  # a new keyframe after moving this far...
KEY_TURN_DEG = 12.0  # ...or turning this much
MAX_KEYFRAMES = 450
MAX_SIDE = 960  # images are processed at this size (build and live alike)
MIN_INLIERS = 25
# Fewer agreeing corners than that still give a rough pose: not trusted on its own, but good enough to tell the
# geometric localizer where to search (position + heading hint), which then makes the exact fix from depth.
CANDIDATE_INLIERS = 12
MAX_TILT_DEG = 12.0
GL_TO_CV = np.diag([1.0, -1.0, -1.0, 1.0])


@dataclass
class KeyView:
    image: np.ndarray  # (h, w, 3) uint8 RGB
    K: np.ndarray  # 3x3 for `image`
    depth_m: np.ndarray  # (hd, wd) float32 metres, 0 = no depth
    t_wc: np.ndarray  # 4x4 camera-to-map, OpenCV camera axes (x right, y down, z forward)


def _cv2():
    import cv2

    return cv2


def _orb():
    cv2 = _cv2()
    return cv2.ORB_create(nfeatures=ORB_FEATURES, scaleFactor=1.2, nlevels=8, fastThreshold=10, edgeThreshold=19, patchSize=19)


def _gray(image: np.ndarray, K: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Grey image at most MAX_SIDE wide/high, with K scaled to match."""
    cv2 = _cv2()
    h, w = image.shape[:2]
    s = min(1.0, MAX_SIDE / max(h, w))
    g = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY) if image.ndim == 3 else image
    if s < 1.0:
        g = cv2.resize(g, (round(w * s), round(h * s)), interpolation=cv2.INTER_AREA)
        K = K.copy()
        K[:2] *= s
    # Even out lighting so the same corner looks alike in bright and dim parts of a room.
    g = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(g)
    return g, K


def detect(gray: np.ndarray, spread: bool = True):
    """ORB keypoints + descriptors, spread over a grid (strongest per cell)."""
    kps, des = _orb().detectAndCompute(gray, None)
    if des is None or not kps:
        return [], np.zeros((0, 32), np.uint8)
    if not spread:
        return list(kps), des
    h, w = gray.shape[:2]
    cells: dict[tuple[int, int], list[int]] = {}
    for i, k in enumerate(kps):
        c = (min(GRID[0] - 1, int(k.pt[0] * GRID[0] / w)), min(GRID[1] - 1, int(k.pt[1] * GRID[1] / h)))
        cells.setdefault(c, []).append(i)
    keep = []
    for idx in cells.values():
        idx.sort(key=lambda i: -kps[i].response)
        keep += idx[:PER_CELL]
    keep.sort()
    return [kps[i] for i in keep], des[keep]


def _depth_at(depth: np.ndarray, u: np.ndarray, v: np.ndarray, sx: float, sy: float) -> np.ndarray:
    """Depth (m) under image points; 0 where missing or on a depth edge (corner of furniture against a wall)."""
    hd, wd = depth.shape
    x = np.clip((u * sx).astype(int), 1, wd - 2)
    y = np.clip((v * sy).astype(int), 1, hd - 2)
    nb = np.stack([depth[y + dy, x + dx] for dy in (-1, 0, 1) for dx in (-1, 0, 1)])
    d = depth[y, x]
    valid = (nb > 0).all(axis=0)
    flat = (nb.max(axis=0) - nb.min(axis=0)) < 0.04 + 0.03 * d
    return np.where(valid & flat, d, 0.0)


def pick_keyframes(poses: list[np.ndarray]) -> list[int]:
    """Indices of frames that see the space from a new spot or direction."""
    chosen: list[int] = []
    for i, T in enumerate(poses):
        if not chosen:
            chosen.append(i)
            continue
        L = poses[chosen[-1]]
        move = np.linalg.norm(T[:3, 3] - L[:3, 3])
        turn = math.degrees(math.acos(np.clip((np.trace(L[:3, :3].T @ T[:3, :3]) - 1) / 2, -1, 1)))
        if move >= KEY_MOVE_M or turn >= KEY_TURN_DEG:
            chosen.append(i)
    if len(chosen) > MAX_KEYFRAMES:
        chosen = [chosen[int(i)] for i in np.linspace(0, len(chosen) - 1, MAX_KEYFRAMES)]
    return chosen


def build_feature_db(views: Iterable[KeyView], total: int, out: Path, progress: Progress | None = None) -> dict:
    """Detect and lift features of each keyframe; write `out` (features.npz). Returns a summary for stats."""
    descs, pts, kf_ids, kf_poses, kf_K, kf_size = [], [], [], [], [], []
    for n, v in enumerate(views):
        gray, K = _gray(v.image, v.K)
        kps, des = detect(gray)
        if progress and n % 10 == 0:
            progress(0.66 + 0.03 * n / max(total, 1), f"Recording visual features {n + 1}/{total}")
        if not len(kps):
            continue
        uv = np.array([k.pt for k in kps], dtype=np.float64)
        hd, wd = v.depth_m.shape
        d = _depth_at(v.depth_m, uv[:, 0], uv[:, 1], wd / gray.shape[1], hd / gray.shape[0])
        ok = d > 0
        if ok.sum() < 30:
            continue
        uv, d, des = uv[ok], d[ok], des[ok]
        cam = np.stack([(uv[:, 0] - K[0, 2]) / K[0, 0] * d, (uv[:, 1] - K[1, 2]) / K[1, 1] * d, d, np.ones_like(d)], 1)
        world = (v.t_wc @ cam.T).T[:, :3]
        kf = len(kf_poses)
        descs.append(des)
        pts.append(world.astype(np.float32))
        kf_ids.append(np.full(len(d), kf, np.int32))
        kf_poses.append(v.t_wc.astype(np.float32))
        kf_K.append(K.astype(np.float32))
        kf_size.append(gray.shape[::-1])
    if not descs:
        raise ValueError("No visual features with depth were found in the scan")
    out_d = {
        "descriptors": np.concatenate(descs),
        "points": np.concatenate(pts),
        "keyframe": np.concatenate(kf_ids),
        "keyframe_poses": np.stack(kf_poses),
        "keyframe_K": np.stack(kf_K),
        "keyframe_size": np.array(kf_size, np.int32),
    }
    np.savez_compressed(out, **out_d)
    return {"keyframes": len(kf_poses), "points": int(len(out_d["points"]))}


def transform_feature_db(path: Path, m: np.ndarray) -> None:
    """Move a feature database with the map (placement)."""
    with np.load(path) as z:
        d = {k: z[k] for k in z.files}
    p = np.c_[d["points"].astype(np.float64), np.ones(len(d["points"]))]
    d["points"] = (m @ p.T).T[:, :3].astype(np.float32)
    d["keyframe_poses"] = np.einsum("ij,njk->nik", m, d["keyframe_poses"].astype(np.float64)).astype(np.float32)
    np.savez_compressed(path, **d)


def merge_feature_dbs(parts: list[tuple[Path, np.ndarray]], out: Path) -> dict | None:
    """Combine the feature databases of merged scans, each moved by its transform."""
    acc: dict[str, list] = {}
    kf_offset = 0
    for path, m in parts:
        if not path.exists():
            continue
        with np.load(path) as z:
            d = {k: z[k] for k in z.files}
        p = np.c_[d["points"].astype(np.float64), np.ones(len(d["points"]))]
        d["points"] = (m @ p.T).T[:, :3].astype(np.float32)
        d["keyframe_poses"] = np.einsum("ij,njk->nik", m, d["keyframe_poses"].astype(np.float64)).astype(np.float32)
        d["keyframe"] = d["keyframe"] + kf_offset
        kf_offset += len(d["keyframe_poses"])
        for k, v in d.items():
            acc.setdefault(k, []).append(v)
    if not acc:
        return None
    merged = {k: np.concatenate(v) for k, v in acc.items()}
    np.savez_compressed(out, **merged)
    return {"keyframes": int(kf_offset), "points": int(len(merged["points"]))}


# ---------------------------------------------------------------- live localization

_cache: dict[tuple, dict] = {}
_lock = threading.Lock()


def _load(path: Path, key: tuple) -> dict:
    stamp = path.stat().st_mtime
    with _lock:
        hit = _cache.get(key)
        if hit and hit["stamp"] == stamp:
            return hit
        cv2 = _cv2()
        with np.load(path) as z:
            db = {k: z[k] for k in z.files}
        matcher = cv2.FlannBasedMatcher(dict(algorithm=6, table_number=6, key_size=12, multi_probe_level=1), dict(checks=64))
        matcher.add([db["descriptors"]])
        matcher.train()
        entry = {"stamp": stamp, "db": db, "matcher": matcher}
        _cache.clear()  # one map at a time is plenty for a single site server
        _cache[key] = entry
        return entry


def available(path: Path) -> bool:
    return path.exists()


def localize(path: Path, key: tuple, image: np.ndarray, K: np.ndarray, T_ar_cam: np.ndarray) -> dict:
    """image: RGB (or grey) live frame; K: its 3x3 intrinsics; T_ar_cam: WebXR camera-to-AR pose (GL axes)
    when the frame was taken. Returns T_map_ar (column-major) and match quality."""
    cv2 = _cv2()
    entry = _load(path, key)
    db, matcher = entry["db"], entry["matcher"]
    gray, Ks = _gray(image, K)
    kps, des = detect(gray, spread=True)
    if len(kps) < 30:
        return {"ok": False, "reason": "Too little detail in view. Point at furniture, door frames or the ceiling edges.", "confidence": 0}

    with _lock:  # FLANN matchers are not thread-safe
        knn = matcher.knnMatch(des, k=2)
    good = [m[0] for m in knn if len(m) == 2 and m[0].distance < 0.8 * m[1].distance and m[0].distance < 64]
    if len(good) < CANDIDATE_INLIERS:
        return {"ok": False, "reason": "Not recognised yet. Pan slowly across the room.", "matches": len(good), "confidence": 0}
    obj = db["points"][[m.trainIdx for m in good]].astype(np.float64)
    img = np.array([kps[m.queryIdx].pt for m in good], dtype=np.float64)
    ok, rvec, tvec, inl = cv2.solvePnPRansac(obj, img, Ks, None, iterationsCount=1500, reprojectionError=6.0,
                                             confidence=0.999, flags=cv2.SOLVEPNP_SQPNP)
    if not ok or inl is None or len(inl) < CANDIDATE_INLIERS:
        return {"ok": False, "reason": "Not recognised yet. Pan slowly across the room.", "matches": len(good),
                "inliers": 0 if inl is None else int(len(inl)), "confidence": 0}
    inl = inl.ravel()
    rvec, tvec = cv2.solvePnPRefineLM(obj[inl], img[inl], Ks, None, rvec, tvec)
    proj, _ = cv2.projectPoints(obj[inl], rvec, tvec, Ks, None)
    err = float(np.mean(np.linalg.norm(proj.reshape(-1, 2) - img[inl], axis=1)))

    T_cam_map = np.eye(4)
    T_cam_map[:3, :3] = cv2.Rodrigues(rvec)[0]
    T_cam_map[:3, 3] = tvec.ravel()
    T_map_cam = np.linalg.inv(T_cam_map) @ GL_TO_CV  # OpenCV camera -> WebXR camera axes
    T_map_ar = T_map_cam @ np.linalg.inv(T_ar_cam)
    up = T_map_ar[:3, :3] @ np.array([0.0, 1.0, 0.0])
    tilt = math.degrees(math.acos(np.clip(up[1], -1, 1)))
    T = level(T_map_ar, T_ar_cam[:3, 3])

    inliers = int(len(inl))
    ratio = inliers / len(good)
    # Confidence of this one frame: enough agreeing corners, a good share of the matches, small error,
    # and a level result. The phone combines several frames before it trusts a position.
    conf = min(1.0, inliers / 120) * min(1.0, ratio / 0.45) * max(0.0, 1 - err / 8) * max(0.0, 1 - tilt / MAX_TILT_DEG)
    kf = np.bincount(db["keyframe"][[good[i].trainIdx for i in inl]]).argmax()
    ok = inliers >= MIN_INLIERS and tilt <= MAX_TILT_DEG and err < 6
    return {
        "ok": bool(ok),
        "T_map_ar": T.T.reshape(-1).tolist(),
        "matches": len(good),
        "inliers": inliers,
        "inlier_ratio": round(ratio, 3),
        "reproj_px": round(err, 2),
        "tilt_deg": round(tilt, 2),
        "confidence": round(float(conf), 3) if ok else 0,
        "keyframe": int(kf),
        # A rough pose (fewer inliers, but level): the phone uses it as a search hint for the depth match.
        "candidate": bool(not ok and tilt <= MAX_TILT_DEG * 1.5 and err < 8),
        **({} if ok else {"reason": "Match was not reliable. Keep panning."}),
    }
