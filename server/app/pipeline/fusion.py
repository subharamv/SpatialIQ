"""Phone depth fusion with drift correction, and planar regularisation of generated meshes.

Why walls bend in phone scans: ARCore's pose drifts a little with every step, so a wall seen again
later is integrated a few centimetres off and the TSDF averages it into a curve or a double
surface. Two fixes:

1. Frame-to-model refinement: before integrating a frame, align its depth points to the surface
   built so far (point-to-plane ICP, levelled to gravity) and keep the correction for the following
   frames too, because drift accumulates.
2. Planar regularisation: find the dominant planes (walls, floor, ceiling), make them exactly
   vertical / horizontal, and project the vertices that belong to them onto the plane.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Callable, Iterable

import numpy as np

Progress = Callable[[float, str], None]

VOXEL = 0.03
MAX_DEPTH = 3.0
MIN_WEIGHT = 2.0


@dataclass
class Frame:
    depth_mm: np.ndarray  # (h, w) uint16, already filtered
    color: np.ndarray  # (h, w, 3) uint8
    K: np.ndarray  # 3x3
    t_wc: np.ndarray  # 4x4 camera-to-world, OpenCV camera axes (x right, y down, z forward)


def _o3d():
    import open3d as o3d

    return o3d


def _seed():
    """Plane fitting is randomized (RANSAC): seed it so the same scan always processes the same way."""
    _o3d().utility.random.seed(1234)


def _level(T: np.ndarray) -> np.ndarray:
    """Keep only yaw of a rotation (corrections must not tilt the gravity-aligned ARCore frame)."""
    z = T[:3, :3] @ np.array([0.0, 0.0, 1.0])
    a = math.atan2(z[0], z[2])
    out = np.eye(4)
    out[:3, :3] = [[math.cos(a), 0, math.sin(a)], [0, 1, 0], [-math.sin(a), 0, math.cos(a)]]
    out[:3, 3] = T[:3, 3]
    return out


def _backproject(depth_mm: np.ndarray, K: np.ndarray, step: int = 2) -> np.ndarray:
    d = depth_mm[::step, ::step].astype(np.float64) / 1000.0
    j, i = np.mgrid[0:depth_mm.shape[0]:step, 0:depth_mm.shape[1]:step]
    m = d > 0
    x = (i[m] + 0.5 - K[0, 2]) / K[0, 0] * d[m]
    y = (j[m] + 0.5 - K[1, 2]) / K[1, 1] * d[m]
    return np.stack([x, y, d[m]], 1)


class DriftCorrector:
    """Frame-to-model alignment with a running correction (applied before ICP, updated after)."""

    def __init__(self, voxel: float = VOXEL):
        o3d = _o3d()
        self.voxel = voxel
        self.model = o3d.geometry.PointCloud()
        self.correction = np.eye(4)  # world_corrected <- world_arcore
        self.accepted = 0
        self.rejected = 0
        self.frames = 0

    def correct(self, pts_cam: np.ndarray, t_wc: np.ndarray) -> np.ndarray:
        o3d = _o3d()
        reg = o3d.pipelines.registration
        T0 = self.correction @ t_wc
        src = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(pts_cam)).voxel_down_sample(self.voxel)
        T = T0
        if len(self.model.points) > 3000 and len(src.points) > 300:
            world = np.asarray(src.points) @ T0[:3, :3].T + T0[:3, 3]
            box = o3d.geometry.AxisAlignedBoundingBox(world.min(0) - 0.3, world.max(0) + 0.3)
            tgt = self.model.crop(box)
            if len(tgt.points) > 500:
                # Normals only where this frame lands (re-estimating the whole model every frame is slow).
                tgt.estimate_normals(o3d.geometry.KDTreeSearchParamHybrid(radius=self.voxel * 3, max_nn=20))
                est = reg.TransformationEstimationPointToPlane()
                Ti = T0
                for dist in (self.voxel * 3, self.voxel * 1.5):
                    Ti = reg.registration_icp(src, tgt, dist, Ti, est, reg.ICPConvergenceCriteria(max_iteration=15)).transformation
                ev = reg.evaluate_registration(src, tgt, self.voxel * 1.5, Ti)
                delta = Ti @ np.linalg.inv(T0)
                step = np.linalg.norm(delta[:3, 3])
                ang = math.degrees(math.acos(np.clip((np.trace(delta[:3, :3]) - 1) / 2, -1, 1)))
                # Accept small, well-supported corrections only (drift is slow; big jumps are mismatches).
                if ev.fitness > 0.6 and step < 0.08 and ang < 3:
                    # Level the correction about the frame's own position so it never tilts the scene.
                    c = (T0 @ np.append(np.asarray(src.get_center()), 1))[:3]
                    D = _level(delta)
                    D[:3, 3] = (delta[:3, :3] @ c + delta[:3, 3]) - D[:3, :3] @ c
                    T = D @ T0
                    self.correction = D @ self.correction
                    self.accepted += 1
                else:
                    self.rejected += 1
        world = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(pts_cam)).voxel_down_sample(self.voxel)
        world.transform(T)
        self.model += world
        self.frames += 1
        if self.frames % 10 == 0 or len(self.model.points) > 400_000:
            self.model = self.model.voxel_down_sample(self.voxel)  # merge repeated observations
        return T


def _pair_error(a: Frame, b: Frame) -> float:
    """Median relative depth disagreement when frame a's depth is reprojected into frame b."""
    da = a.depth_mm[::3, ::3].astype(np.float64) / 1000.0
    j, i = np.mgrid[0:a.depth_mm.shape[0]:3, 0:a.depth_mm.shape[1]:3]
    m = (da > 0.3) & (da < MAX_DEPTH)
    if m.sum() < 200:
        return float("nan")
    P = np.stack([(i[m] + 0.5 - a.K[0, 2]) / a.K[0, 0] * da[m], (j[m] + 0.5 - a.K[1, 2]) / a.K[1, 1] * da[m], da[m]], 1)
    W = P @ a.t_wc[:3, :3].T + a.t_wc[:3, 3]
    Q = (W - b.t_wc[:3, 3]) @ b.t_wc[:3, :3]
    with np.errstate(divide="ignore", invalid="ignore"):
        u = np.floor(b.K[0, 0] * Q[:, 0] / Q[:, 2] + b.K[0, 2]).astype(np.int64)
        v = np.floor(b.K[1, 1] * Q[:, 1] / Q[:, 2] + b.K[1, 2]).astype(np.int64)
    h, w = b.depth_mm.shape
    ok = (Q[:, 2] > 0.3) & (u >= 0) & (u < w) & (v >= 0) & (v < h)
    db = b.depth_mm[v[ok], u[ok]].astype(np.float64) / 1000.0
    s = db > 0
    if s.sum() < 200:
        return float("nan")
    return float(np.median(np.abs(db[s] - Q[ok, 2][s]) / Q[ok, 2][s]))


def capture_check(frames: list[Frame], max_error: float = 0.045) -> tuple[set[int], dict]:
    """Frames whose depth disagrees with both neighbours (reprojected) by more than max_error of the
    distance: a bad depth estimate or a pose glitch. Fusing them is what thickens walls and adds
    floating noise; their neighbours cover the same view. Returns (indexes to drop, report)."""
    n = len(frames)
    err = np.full(n, np.nan)
    pair = [_pair_error(frames[k], frames[k + 1]) for k in range(n - 1)]
    for k in range(n):
        around = [e for e in ((pair[k - 1] if k > 0 else np.nan), (pair[k] if k < n - 1 else np.nan)) if np.isfinite(e)]
        if around:
            err[k] = min(around)  # bad only if it disagrees with both neighbours
    bad = {k for k in range(n) if np.isfinite(err[k]) and err[k] > max_error}
    fin = err[np.isfinite(err)]
    return bad, {
        "frames": n,
        "dropped": len(bad),
        "consistency_median_pct": round(float(np.median(fin)) * 100, 2) if len(fin) else None,
        "consistency_p90_pct": round(float(np.percentile(fin, 90)) * 100, 2) if len(fin) else None,
    }


def _floor_ratios(fr: Frame, floor_y: float) -> np.ndarray:
    """measured depth / true depth for pixels that look at the floor plane y = floor_y (furniture and
    walls are far off that ratio and are dropped)."""
    d = fr.depth_mm[::2, ::2].astype(np.float64) / 1000.0
    j, i = np.mgrid[0:fr.depth_mm.shape[0]:2, 0:fr.depth_mm.shape[1]:2]
    m = d > 0.2
    ray = np.stack([(i[m] + 0.5 - fr.K[0, 2]) / fr.K[0, 0], (j[m] + 0.5 - fr.K[1, 2]) / fr.K[1, 1], np.ones(m.sum())], 1)
    ray = ray @ fr.t_wc[:3, :3].T  # world direction per unit of depth
    down = ray[:, 1] < -0.25
    t = (floor_y - fr.t_wc[1, 3]) / np.where(down, ray[:, 1], -1.0)
    ok = down & (t > 0.5) & (t < 3.0)
    r = d[m][ok] / t[ok]
    return r[np.abs(r - 1) < 0.35]


def depth_scales(frames: list[Frame], window: int = 9) -> tuple[np.ndarray, dict]:
    """Per-frame depth correction calibrated on the floor.

    Phone depth-from-motion (no depth sensor) drifts in scale by about +-10 % over a walk, slowly, and
    the error is correlated across each frame, so fusion cannot average it out: floors bend and walls
    thicken. The floor is a known plane, so every frame that sees it tells how long its depth reads.
    The floor height itself is unknown (the browser's local-floor is an estimate, often ~0.3 m off);
    it is the height at which the scales average to 1 (the phone's metric scale is right on average).
    Returns (scale per frame, divide depth by it; info)."""
    cam_y = np.median([f.t_wc[1, 3] for f in frames])
    best = None
    for floor_y in np.arange(cam_y - 2.2, cam_y - 0.6, 0.02):
        sc = [np.median(r) for r in (_floor_ratios(f, floor_y) for f in frames[::3]) if len(r) > 300]
        if len(sc) >= max(5, len(frames[::3]) // 4):
            score = abs(np.median(sc) - 1.0)
            if best is None or score < best[0]:
                best = (score, floor_y)
    if best is None:
        return np.ones(len(frames)), {"applied": False, "reason": "too little floor in view"}
    floor_y = best[1]
    raw = np.full(len(frames), np.nan)
    for k, f in enumerate(frames):
        r = _floor_ratios(f, floor_y)
        if len(r) > 300:
            raw[k] = np.median(r)
    ok = np.nonzero(np.isfinite(raw))[0]
    smooth = np.array([np.median(raw[ok[max(0, i - window // 2): i + window // 2 + 1]]) for i in range(len(ok))])
    scales = np.clip(np.interp(np.arange(len(frames)), ok, smooth), 0.8, 1.25)
    return scales, {"applied": True, "floor_y": round(float(floor_y), 3), "frames_with_floor": int(len(ok)),
                    "scale_p10_p90": [round(float(np.percentile(scales, 10)), 3), round(float(np.percentile(scales, 90)), 3)]}


def fuse(frames: Iterable[Frame], total: int, progress: Progress, refine: bool = True, max_depth: float = MAX_DEPTH):
    """TSDF-fuse frames (optionally drift-corrected). Returns (legacy mesh or None, used, corrected poses)."""
    o3d = _o3d()
    import open3d.core as o3c

    dev = o3c.Device("CPU:0")
    vbg = o3d.t.geometry.VoxelBlockGrid(
        attr_names=("tsdf", "weight", "color"),
        attr_dtypes=(o3c.float32, o3c.float32, o3c.float32),
        attr_channels=((1), (1), (3)),
        voxel_size=VOXEL,
        block_resolution=8,
        block_count=10_000,  # initial capacity (~100 MB); the hash map grows for larger spaces
        device=dev,
    )
    corrector = DriftCorrector() if refine else None
    poses = []
    used = 0
    for k, fr in enumerate(frames):
        T = corrector.correct(_backproject(fr.depth_mm, fr.K), fr.t_wc) if corrector else fr.t_wc
        poses.append(T)
        K = o3c.Tensor(fr.K.astype(float))
        extrinsic = o3c.Tensor(np.linalg.inv(T))
        depth_t = o3d.t.geometry.Image(o3c.Tensor(fr.depth_mm)).to(dev)
        color_t = o3d.t.geometry.Image(o3c.Tensor(np.ascontiguousarray(fr.color))).to(dev)
        blocks = vbg.compute_unique_block_coordinates(depth_t, K, extrinsic, 1000.0, max_depth)
        vbg.integrate(blocks, depth_t, color_t, K, K, extrinsic, 1000.0, max_depth)
        used += 1
        if k % 10 == 0:
            progress(0.1 + 0.5 * k / max(total, 1), f"Fusing depth frame {k + 1}/{total}")
    if not used:
        return None, 0, poses, corrector
    mesh = vbg.extract_triangle_mesh(weight_threshold=MIN_WEIGHT).to_legacy()
    return mesh, used, poses, corrector


def snap_floors(mesh, tol: float = 0.08, min_area: float = 2.0):
    """Make each floor level one exact horizontal plane: upward-facing surfaces within `tol` of a floor
    level are projected onto it. Phone depth leaves floors as gentle bowls of +-5-10 cm (too wide for
    plane RANSAC at wall precision); furniture tops (> 30 cm up) and ramps are not touched.
    Returns (mesh, [floor heights])."""
    o3d = _o3d()
    _seed()
    mesh.compute_vertex_normals()
    V = np.asarray(mesh.vertices).copy()
    N = np.asarray(mesh.vertex_normals)
    up = N[:, 1] > 0.9
    if up.sum() < 100:
        return mesh, []
    # Floor levels: height histogram of upward vertices, peaks with enough area, lowest first.
    hist, edges = np.histogram(V[up, 1], bins=np.arange(V[up, 1].min() - 0.05, V[up, 1].max() + 0.1, 0.05))
    order = np.argsort(-hist)
    levels: list[float] = []
    area_per_vertex = float(np.asarray(mesh.get_surface_area())) / max(len(V), 1)
    for b in order:
        if hist[b] * area_per_vertex < min_area:
            break
        y = (edges[b] + edges[b + 1]) / 2
        if all(abs(y - l) > 1.8 for l in levels):  # one floor per storey (>= 1.8 m apart)
            levels.append(float(y))
    snapped = []
    for y0 in sorted(levels):
        near = up & (np.abs(V[:, 1] - y0) < tol * 2)
        if near.sum() < 100:
            continue
        pc = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(V[near]))
        (a, b, c, d), _ = pc.segment_plane(tol / 2, 3, 2000)
        y = float(np.median(V[near, 1])) if abs(b) < 0.97 else float(-d / b - (a * V[near, 0].mean() + c * V[near, 2].mean()) / b)
        sel = up & (np.abs(V[:, 1] - y) < tol)
        V[sel, 1] = y  # exactly level (gravity is known), no tilt from depth error
        snapped.append(round(y, 3))
    mesh.vertices = o3d.utility.Vector3dVector(V)
    mesh.compute_vertex_normals()
    return mesh, snapped


def regularize_planes(mesh, dist: float = 0.035, max_planes: int = 24, min_share: float = 0.01, min_points: int = 400):
    """Flatten walls, floors and ceilings: RANSAC planes, snapped to exact vertical / horizontal, with
    each plane's vertices (whose normals agree) projected onto it. Furniture and edges are left alone.
    Returns (mesh, planes found)."""
    o3d = _o3d()
    _seed()
    mesh.compute_vertex_normals()
    V = np.asarray(mesh.vertices).copy()
    N = np.asarray(mesh.vertex_normals)
    remaining = np.arange(len(V))
    found = 0
    need = max(min_points, int(min_share * len(V)))
    for _ in range(max_planes):
        if len(remaining) < need:
            break
        pcd = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(V[remaining]))
        (a, b, c, d), inl = pcd.segment_plane(distance_threshold=dist, ransac_n=3, num_iterations=3000)
        inl = np.asarray(inl)
        if len(inl) < need:
            break
        n = np.array([a, b, c]) / np.linalg.norm([a, b, c])
        idx = remaining[inl]
        if abs(n[1]) > 0.97:  # floor / ceiling / table top: exactly horizontal
            n = np.array([0.0, np.sign(n[1]), 0.0])
        elif abs(n[1]) < 0.12:  # wall: exactly vertical
            n = np.array([n[0], 0.0, n[2]]) / np.linalg.norm([n[0], n[2]])
        else:  # slanted (ramp, roof): leave as found
            remaining = np.setdiff1d(remaining, idx, assume_unique=True)
            continue
        agree = np.abs(N[idx] @ n) > 0.8  # vertices that really lie on this surface
        sel = idx[agree]
        if len(sel) < need // 2:
            remaining = np.setdiff1d(remaining, idx, assume_unique=True)
            continue
        offset = np.median(V[sel] @ n)
        V[sel] -= np.outer(V[sel] @ n - offset, n)
        found += 1
        remaining = np.setdiff1d(remaining, idx, assume_unique=True)
    mesh.vertices = o3d.utility.Vector3dVector(V)
    mesh.compute_vertex_normals()
    return mesh, found
