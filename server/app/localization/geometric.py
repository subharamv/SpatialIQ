"""Geometric localization: register a live depth point cloud from the phone (AR session frame)
against the map mesh, so no QR code or external VPS is needed.

Both frames are gravity-aligned (+Y up) and the AR session's local-floor origin sits on the floor,
so only x, z and heading are unknown, the same problem as matching a 2D laser scan to a floor plan:

- Global (no prior): rasterise walls seen by the phone (vertical surfaces 0.3-2 m above the floor)
  and cross-correlate them with the map's wall raster for every heading (OpenCV matchTemplate).
  The best distinct peaks are refined with 3D point-to-plane ICP, levelled after every step.
- Tracking (prior given): ICP only, from the current transform; corrects drift while walking.
"""

from __future__ import annotations

import math
import threading
from pathlib import Path

import numpy as np

from ..pipeline.geometry import load_trimesh

VOXEL = 0.06  # 3D registration resolution (m)
GRID = 0.15  # top-down wall raster cell (m); ICP removes the remaining error
PAD = 48  # raster margin (cells) so circular FFT correlation never wraps a live template (<= 7 m)
WALL_BAND = (0.3, 2.0)  # height above floor used for walls: above skirting clutter, below ceilings
YAW_STEP = 3  # degrees
MIN_POINTS = 400
MIN_WALL_POINTS = 150
_cache: dict[tuple[str, int], dict] = {}
_lock = threading.Lock()


def _o3d():
    import open3d as o3d

    return o3d


def _normals(pcd):
    o3d = _o3d()
    pcd.estimate_normals(o3d.geometry.KDTreeSearchParamHybrid(radius=VOXEL * 3, max_nn=30))
    return pcd


def _walls_xz(pts: np.ndarray, normals: np.ndarray, floor_y: float) -> np.ndarray:
    h = pts[:, 1] - floor_y
    m = (np.abs(normals[:, 1]) < 0.35) & (h > WALL_BAND[0]) & (h < WALL_BAND[1])
    return pts[m][:, [0, 2]]


def map_model(mesh_path: Path, key: tuple[str, int], floors: list[float]) -> dict:
    """Map surface samples (for ICP) and a blurred top-down wall raster per floor (cached per version)."""
    import cv2
    from scipy import fft

    with _lock:
        if key in _cache:
            return _cache[key]
    o3d = _o3d()
    mesh = load_trimesh(mesh_path)
    n = int(np.clip(mesh.area / (VOXEL / 2) ** 2, 100_000, 1_500_000))
    pcd = _normals(o3d.geometry.PointCloud(o3d.utility.Vector3dVector(mesh.sample(n))).voxel_down_sample(VOXEL))
    from scipy import ndimage

    pts, nrm = np.asarray(pcd.points), np.asarray(pcd.normals)
    origin = pts[:, [0, 2]].min(0) - GRID * 2
    cells = np.floor((pts[:, [0, 2]] - origin) / GRID).astype(int)
    size = (fft.next_fast_len(int(cells[:, 1].max()) + 3 + PAD), fft.next_fast_len(int(cells[:, 0].max()) + 3 + PAD))
    up = nrm[:, 1] > 0.8
    vertical = np.abs(nrm[:, 1]) < 0.35
    layers = []
    for fy in floors or [float(np.percentile(pts[:, 1], 2))]:
        # Ground height under every cell (lowest upward surface near this level, gaps filled from the
        # nearest ground), so sloped or stepped floors still give the right "height above floor".
        near_level = np.abs(pts[:, 1] - fy) < 1.5
        g = up & near_level
        if g.sum() < MIN_WALL_POINTS:
            continue
        ground = np.full(size, np.inf, np.float32)
        np.minimum.at(ground, (cells[g, 1], cells[g, 0]), pts[g, 1].astype(np.float32))
        known = np.isfinite(ground)
        nearest = ndimage.distance_transform_edt(~known, return_distances=False, return_indices=True)
        ground = ground[nearest[0], nearest[1]]

        h = pts[:, 1] - ground[cells[:, 1], cells[:, 0]]
        w = vertical & (np.abs(pts[:, 1] - fy) < 3.0) & (h > WALL_BAND[0]) & (h < WALL_BAND[1])
        if w.sum() < MIN_WALL_POINTS:
            continue
        img = np.zeros(size, np.float32)  # rows = z, cols = x
        img[cells[w, 1], cells[w, 0]] = 1.0
        img = cv2.GaussianBlur(img, (0, 0), 1.0)  # tolerance for depth noise and small drift
        img /= max(float(img.max()), 1e-6)
        layers.append({"floor_y": fy, "origin": origin, "shape": img.shape, "ground": ground,
                       "F": fft.rfft2(img, workers=-1)})
    model = {"pcd": pcd, "layers": layers}
    with _lock:
        while len(_cache) >= 4:
            _cache.pop(next(iter(_cache)))
        _cache[key] = model
    return model


def _yaw_matrix(deg: float) -> np.ndarray:
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])


def level(T: np.ndarray, pivot: np.ndarray) -> np.ndarray:
    """Yaw-only version of T that keeps `pivot` where T puts it (both frames are gravity-aligned)."""
    z = T[:3, :3] @ np.array([0.0, 0.0, 1.0])
    R = _yaw_matrix(math.degrees(math.atan2(z[0], z[2])))
    out = np.eye(4)
    out[:3, :3] = R
    out[:3, 3] = (T[:3, :3] @ pivot + T[:3, 3]) - R @ pivot
    return out


def _crop(tgt, src, T: np.ndarray, margin: float = 1.5):
    """Map points around where T puts the live cloud: ICP rebuilds a KD-tree of its target on every
    call, so registering against a whole building is slow and lets ICP slide to far-away look-alikes."""
    o3d = _o3d()
    p = np.asarray(src.points) @ T[:3, :3].T + T[:3, 3]
    box = o3d.geometry.AxisAlignedBoundingBox(p.min(0) - margin, p.max(0) + margin)
    return tgt.crop(box)


def _refine(src, tgt, T: np.ndarray, pivot: np.ndarray) -> np.ndarray:
    o3d = _o3d()
    tgt = _crop(tgt, src, T)
    if len(tgt.points) < MIN_POINTS:
        return T
    est = o3d.pipelines.registration.TransformationEstimationPointToPlane()
    for dist in (VOXEL * 5, VOXEL * 2.5, VOXEL * 1.5):
        reg = o3d.pipelines.registration.registration_icp(
            src, tgt, dist, T, est, o3d.pipelines.registration.ICPConvergenceCriteria(max_iteration=25)
        )
        T = level(reg.transformation, pivot)
    return T


def _evaluate(src, tgt, T: np.ndarray) -> tuple[float, float]:
    ev = _o3d().pipelines.registration.evaluate_registration(src, _crop(tgt, src, T, 0.5), VOXEL * 1.5, T)
    return float(ev.fitness), float(ev.inlier_rmse)


def _global_candidates(live_xz: np.ndarray, layers: list[dict], near: tuple[float, ...] | None,
                       yaw_hint: tuple[float, float] | None = None, top: int = 8) -> list[tuple[float, np.ndarray]]:
    """Top distinct (score, T_map_ar) from wall-raster correlation over headings and floors.
    `near` = (x, z, radius[, ar_x, ar_z]) in the map frame limits where the user may land; the user is
    at (ar_x, ar_z) in the AR frame (default: the centroid of the walls seen);
    `yaw_hint` = (yaw deg, tolerance deg) of the AR -> map rotation limits the headings tried."""
    from scipy import fft

    c = live_xz.mean(0)
    found: list[tuple[float, float, np.ndarray, float]] = []  # score, yaw, map xz of the live centroid, floor
    suppress = int(round(1.0 / GRID))
    yaws = range(0, 360, YAW_STEP)
    if yaw_hint is not None:
        yaws = [y for y in yaws if abs((y - yaw_hint[0] + 180) % 360 - 180) <= yaw_hint[1]]
    for yaw in yaws:
        R = _yaw_matrix(yaw)[[0, 2]][:, [0, 2]]
        q = (live_xz - c) @ R.T
        qmin = q.min(0)
        idx = np.floor((q - qmin) / GRID).astype(int)
        if idx.max() >= PAD:
            idx = idx[(idx < PAD).all(1)]  # keep the template within the raster margin
        for layer in layers:
            tmpl = np.zeros(layer["shape"], np.float32)
            tmpl[idx[:, 1], idx[:, 0]] = 1.0
            mass = float(tmpl.sum())
            # circular cross-correlation: res[r, c] = sum tmpl[i, j] * img[r + i, c + j]
            res = fft.irfft2(layer["F"] * np.conj(fft.rfft2(tmpl, workers=-1)), s=layer["shape"], workers=-1) / mass
            res[res.shape[0] - PAD:, :] = 0
            res[:, res.shape[1] - PAD:] = 0
            if near is not None:
                user_ar = np.array(near[3:5]) if len(near) >= 5 else c
                off = R @ (user_ar - c)  # user's map position relative to the live centroid's
                rows, cols = np.ogrid[: res.shape[0], : res.shape[1]]
                ux = layer["origin"][0] + cols * GRID - qmin[0] + off[0]
                uz = layer["origin"][1] + rows * GRID - qmin[1] + off[1]
                res[(ux - near[0]) ** 2 + (uz - near[1]) ** 2 > near[2] ** 2] = 0
            for _ in range(2):  # two best peaks per heading
                r, col = np.unravel_index(int(np.argmax(res)), res.shape)
                score = float(res[r, col])
                if score <= 0:
                    break
                centroid = layer["origin"] + np.array([col, r]) * GRID - qmin  # map xz of the live centroid
                gr, gc = np.clip(np.floor((centroid - layer["origin"]) / GRID).astype(int)[::-1], 0,
                                 np.array(layer["shape"]) - 1)
                found.append((score, yaw, centroid, float(layer["ground"][gr, gc])))  # AR floor -> local ground
                res[max(0, r - suppress):r + suppress + 1, max(0, col - suppress):col + suppress + 1] = 0
    found.sort(key=lambda f: -f[0])
    picked: list[tuple[float, np.ndarray]] = []
    kept: list[tuple[float, np.ndarray]] = []
    for score, yaw, centroid, fy in found:
        if any(np.linalg.norm(centroid - p) < 1.0 and abs((yaw - y + 180) % 360 - 180) < 15 for y, p in kept):
            continue
        kept.append((yaw, centroid))
        T = np.eye(4)
        T[:3, :3] = _yaw_matrix(yaw)
        live_c3 = np.array([c[0], 0.0, c[1]])
        T[:3, 3] = np.array([centroid[0], fy, centroid[1]]) - T[:3, :3] @ live_c3  # AR floor (y=0) -> map floor
        picked.append((score, T))
        if len(picked) >= top:
            break
    return picked


def localize(mesh_path: Path, key: tuple[str, int], points: np.ndarray, init: np.ndarray | None,
             floors: list[float], near: tuple[float, ...] | None = None,
             yaw_hint: tuple[float, float] | None = None) -> dict:
    """points: (N, 3) in the AR session frame. Returns T_map_ar (AR -> map, column-major) and quality."""
    o3d = _o3d()
    model = map_model(mesh_path, key, floors)
    tgt = model["pcd"]
    src = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(points.astype(np.float64))).voxel_down_sample(VOXEL)
    src, _ = src.remove_statistical_outlier(nb_neighbors=16, std_ratio=2.0)
    if len(src.points) < MIN_POINTS:
        return {"ok": False, "reason": "Not enough surface seen yet. Pan the camera slowly across walls and floor."}
    _normals(src)
    pivot = np.asarray(src.get_center())

    if init is not None:
        T = _refine(src, tgt, level(init, pivot), pivot)
        fitness, rmse = _evaluate(src, tgt, T)
        moved = float(np.linalg.norm((T @ np.append(pivot, 1))[:3] - (init @ np.append(pivot, 1))[:3]))
        ok = fitness >= 0.5 and rmse < VOXEL and moved < 1.0
        return {"ok": ok, "mode": "track", "T_map_ar": T.T.reshape(-1).tolist(), "fitness": round(fitness, 3),
                "rmse": round(rmse, 4), "correction_m": round(moved, 3), "points": len(src.points),
                **({} if ok else {"reason": "Tracking check failed"})}

    live_xz = _walls_xz(np.asarray(src.points), np.asarray(src.normals), 0.0)
    if len(live_xz) < MIN_WALL_POINTS:
        return {"ok": False, "reason": "Point the camera at walls (not only the floor) and pan slowly."}
    results = []
    for _, T0 in _global_candidates(live_xz, model["layers"], near, yaw_hint):
        T = _refine(src, tgt, T0, pivot)
        fitness, rmse = _evaluate(src, tgt, T)
        results.append((fitness, rmse, T))
    if not results:
        return {"ok": False, "reason": "This map has no walls to match against."}
    results.sort(key=lambda r: -r[0])
    fitness, rmse, T = results[0]
    # Ambiguity: a different place that fits nearly as well (repeated rooms, long corridors).
    runner_up = next((r[0] for r in results[1:] if np.linalg.norm(r[2][:3, 3] - T[:3, 3]) > 1.0), 0.0)
    ok = fitness >= 0.5 and rmse < VOXEL
    return {
        "ok": bool(ok),
        "mode": "global",
        "T_map_ar": T.T.reshape(-1).tolist(),
        "fitness": round(fitness, 3),
        "rmse": round(rmse, 4),
        "margin": round(fitness - runner_up, 3),
        "ambiguous": bool(fitness - runner_up < 0.1),
        "points": len(src.points),
        **({} if ok else {"reason": "No confident match yet. Keep panning across distinctive walls and furniture."}),
    }
