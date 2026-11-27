"""Texture baking for phone scans: UV atlas + projection of the camera frames onto the mesh.

Output is a textured mesh like MultiSet's (one atlas image, unlit material), much sharper than
per-vertex colour. Every texel gets a weighted blend of the frames that see it (visibility checked
by ray casting the mesh from each camera), which also hides exposure seams between frames.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

import numpy as np

Progress = Callable[[float, str], None]


@dataclass
class View:
    rgb: np.ndarray  # (h, w, 3) uint8
    K: np.ndarray  # 3x3 for this image's resolution
    t_wc: np.ndarray  # 4x4 camera-to-world, OpenCV axes (x right, y down, z forward)


@dataclass
class TexturedMesh:
    vertices: np.ndarray  # (n, 3) float
    faces: np.ndarray  # (m, 3) int
    uv: np.ndarray  # (n, 2) float, glTF convention (v down from the top of the image)
    texture: np.ndarray  # (s, s, 3) uint8


def _o3d():
    import open3d as o3d

    return o3d


def _bilinear(img: np.ndarray, x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Bilinear colour lookup at float pixel coordinates (any count; cv2.remap caps a row at 32767)."""
    x0 = np.floor(x).astype(np.int64)
    y0 = np.floor(y).astype(np.int64)
    fx = (x - x0)[:, None]
    fy = (y - y0)[:, None]
    h, w = img.shape[:2]
    x1 = np.minimum(x0 + 1, w - 1)
    y1 = np.minimum(y0 + 1, h - 1)
    im = img.astype(np.float64)
    top = im[y0, x0] * (1 - fx) + im[y0, x1] * fx
    bot = im[y1, x0] * (1 - fx) + im[y1, x1] * fx
    return top * (1 - fy) + bot * fy


def pick_keyframes(views: list[View], max_views: int = 48) -> list[int]:
    """Spread keyframes over the walk: at least 0.3 m or 15 degrees apart, evenly thinned to max_views."""
    picked: list[int] = []
    for i, v in enumerate(views):
        if not picked:
            picked.append(i)
            continue
        p = views[picked[-1]].t_wc
        dist = np.linalg.norm(v.t_wc[:3, 3] - p[:3, 3])
        ang = np.degrees(np.arccos(np.clip(v.t_wc[:3, 2] @ p[:3, 2], -1, 1)))
        if dist > 0.3 or ang > 15:
            picked.append(i)
    if len(picked) > max_views:
        picked = [picked[int(round(k))] for k in np.linspace(0, len(picked) - 1, max_views)]
    return picked


def _sharpness(img: np.ndarray) -> float:
    """Variance of the Laplacian of the grey image: low for motion-blurred photos."""
    g = img.mean(2)
    lap = -4 * g[1:-1, 1:-1] + g[:-2, 1:-1] + g[2:, 1:-1] + g[1:-1, :-2] + g[1:-1, 2:]
    return float(lap.var())


def bake(vertices: np.ndarray, faces: np.ndarray, views: list[View], progress: Progress,
         size: int = 4096, max_views: int = 48, keep_ratio: float = 0.0, sharpness_weight: bool = False) -> TexturedMesh:
    """4096 by default: on a real Pixel scan it gave the lowest colour error against held-out photos (2K 23.3,
    4K 22.8 /255); keeping only the best views looked crisper but misplaced more detail (27.4), because phone
    pose/depth errors are several pixels. keep_ratio > 0: per texel, blend only views whose weight is at least keep_ratio x the best view's
    (sharper, less ghosting from small pose errors; 0 blends every view). sharpness_weight: favour
    sharp photos over motion-blurred ones."""
    import cv2

    o3d = _o3d()
    progress(0.62, "Unwrapping texture atlas")
    tmesh = o3d.t.geometry.TriangleMesh()
    tmesh.vertex.positions = o3d.core.Tensor(vertices.astype(np.float32))
    tmesh.triangle.indices = o3d.core.Tensor(faces.astype(np.int64))
    import os

    tmesh.compute_uvatlas(size=size, gutter=2.0, parallel_partitions=max(1, min(16, os.cpu_count() or 1)))
    tri_uv = tmesh.triangle.texture_uvs.numpy().reshape(-1, 3, 2)  # per corner, v up (OpenGL)

    # Rasterise the atlas: triangle id per texel.
    progress(0.64, "Rasterising atlas")
    tri_id = np.full((size, size), -1, np.int32)
    px = tri_uv * [size, size]
    px[..., 1] = size - px[..., 1]  # image rows go down
    pts = np.round(px * 4).astype(np.int32)  # 2 bits sub-pixel precision for fillPoly
    for t in range(len(faces)):
        cv2.fillPoly(tri_id, [pts[t]], int(t), lineType=cv2.LINE_8, shift=2)

    rows, cols = np.nonzero(tri_id >= 0)
    tid = tri_id[rows, cols]
    # Barycentric coordinates of texel centres -> 3D position and face normal.
    c = np.stack([cols + 0.5, rows + 0.5], 1)
    a, b, cc = px[tid, 0], px[tid, 1], px[tid, 2]
    v0, v1, v2 = b - a, cc - a, c - a
    d00 = (v0 * v0).sum(1); d01 = (v0 * v1).sum(1); d11 = (v1 * v1).sum(1)
    d20 = (v2 * v0).sum(1); d21 = (v2 * v1).sum(1)
    den = d00 * d11 - d01 * d01
    den[np.abs(den) < 1e-12] = 1e-12
    w1 = (d11 * d20 - d01 * d21) / den
    w2 = (d00 * d21 - d01 * d20) / den
    w0 = 1 - w1 - w2
    F = faces[tid]
    P = w0[:, None] * vertices[F[:, 0]] + w1[:, None] * vertices[F[:, 1]] + w2[:, None] * vertices[F[:, 2]]
    fn = np.cross(vertices[faces[:, 1]] - vertices[faces[:, 0]], vertices[faces[:, 2]] - vertices[faces[:, 0]])
    fn /= np.linalg.norm(fn, axis=1, keepdims=True) + 1e-12
    Nrm = fn[tid]

    # Visibility by ray casting our own mesh from each keyframe.
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(tmesh.vertex.positions, o3d.core.Tensor(faces.astype(np.uint32)))
    P = P.astype(np.float32)
    Nrm = Nrm.astype(np.float32)
    keys = pick_keyframes(views, max_views)
    sharp = np.array([_sharpness(views[k].rgb) for k in keys]) if sharpness_weight else np.ones(len(keys))
    sharp = np.clip(np.sqrt(sharp / max(np.median(sharp), 1e-6)), 0.5, 1.5)

    def visible(v):
        """Texels this view sees: (index, u, v, distance, cos) after frustum, angle and occlusion tests."""
        R, t = v.t_wc[:3, :3], v.t_wc[:3, 3]
        cam = (P - t) @ R  # world -> camera
        z = cam[:, 2]
        h, w = v.rgb.shape[:2]
        with np.errstate(divide="ignore", invalid="ignore"):
            u = v.K[0, 0] * cam[:, 0] / z + v.K[0, 2]
            vv = v.K[1, 1] * cam[:, 1] / z + v.K[1, 2]
        ok = (z > 0.25) & (z < 4.0) & (u >= 0) & (u < w - 1) & (vv >= 0) & (vv < h - 1)
        idx = np.nonzero(ok)[0]
        if not len(idx):
            return None
        to_cam = t - P[idx]
        dist = np.linalg.norm(to_cam, axis=1)
        cos = np.abs((to_cam / dist[:, None] * Nrm[idx]).sum(1))
        good = cos > 0.25  # grazing views smear the texture
        idx, dist, cos = idx[good], dist[good], cos[good]
        # Occlusion: the first surface hit along the ray must be this texel.
        rays = np.concatenate([np.tile(t, (len(idx), 1)), -(to_cam[good] / dist[:, None])], 1).astype(np.float32)
        hit = scene.cast_rays(o3d.core.Tensor(rays))["t_hit"].numpy()
        vis = np.abs(hit - dist) < 0.04
        idx, dist, cos = idx[vis], dist[vis], cos[vis]
        if not len(idx):
            return None
        return idx, u[idx], vv[idx], dist, cos

    # Pass 1 (only with keep_ratio): best view weight per texel.
    best = np.zeros(len(P), np.float32)
    if keep_ratio > 0:
        for n, k in enumerate(keys):
            r = visible(views[k])
            if r is not None:
                idx, _, _, dist, cos = r
                np.maximum.at(best, idx, (cos ** 3 / (dist ** 2 + 0.1) * sharp[n]).astype(np.float32))
            if n % 8 == 0:
                progress(0.66 + 0.02 * n / len(keys), f"Ranking photo views {n + 1}/{len(keys)}")

    acc = np.zeros((len(P), 3), np.float32)
    wsum = np.zeros(len(P), np.float32)
    for n, k in enumerate(keys):
        v = views[k]
        r = visible(v)
        if r is None:
            continue
        idx, uu, vvv, dist, cos = r
        wgt = cos ** 3 / (dist ** 2 + 0.1) * sharp[n]  # face-on, close and sharp views dominate
        if keep_ratio > 0:
            keep = wgt >= keep_ratio * best[idx]
            idx, uu, vvv, wgt = idx[keep], uu[keep], vvv[keep], wgt[keep]
            if not len(idx):
                continue
        col = _bilinear(v.rgb, uu, vvv)
        # Exposure compensation: phones change exposure from frame to frame, which shows as patchy
        # seams. Scale this frame to match what is already baked where they overlap.
        overlap = wsum[idx] > 0
        if overlap.sum() > 500:
            have = (acc[idx[overlap]] / wsum[idx[overlap], None]).mean(1)
            mine = col[overlap].mean(1)
            ok_l = (have > 15) & (mine > 15) & (have < 245) & (mine < 245)  # ignore clipped pixels
            if ok_l.sum() > 200:
                col *= float(np.clip(np.median(have[ok_l] / mine[ok_l]), 0.7, 1.4))
        acc[idx] += (col * wgt[:, None]).astype(np.float32)
        wsum[idx] += wgt
        if n % 6 == 0:
            progress(0.68 + 0.02 * n / len(keys), f"Projecting photos onto the mesh {n + 1}/{len(keys)}")

    tex = np.zeros((size, size, 3), np.uint8)
    seen = wsum > 0
    tex[rows[seen], cols[seen]] = np.clip(acc[seen] / wsum[seen, None], 0, 255).astype(np.uint8)
    # Fill unseen texels and the atlas gutters from neighbours (avoids dark seams when mip-mapped).
    filled = np.zeros((size, size), np.uint8)
    filled[rows[seen], cols[seen]] = 255
    hole = (filled == 0).astype(np.uint8) * 255
    small = cv2.resize(tex, (size // 4, size // 4), interpolation=cv2.INTER_AREA)
    small_mask = cv2.resize(hole, (size // 4, size // 4), interpolation=cv2.INTER_NEAREST)
    small = cv2.inpaint(small, small_mask, 3, cv2.INPAINT_TELEA)
    up = cv2.resize(small, (size, size), interpolation=cv2.INTER_LINEAR)
    tex[hole > 0] = up[hole > 0]

    # Per-corner UVs -> unique (vertex, uv) pairs for glTF.
    corner_v = faces.reshape(-1)
    corner_uv = tri_uv.reshape(-1, 2)
    key = np.concatenate([corner_v[:, None].astype(np.float64), np.round(corner_uv * 1e6)], 1)
    uniq, inverse = np.unique(key, axis=0, return_inverse=True)
    out_v = vertices[uniq[:, 0].astype(np.int64)]
    out_uv = uniq[:, 1:] / 1e6
    out_uv[:, 1] = 1.0 - out_uv[:, 1]  # glTF: v from the top
    return TexturedMesh(out_v, inverse.reshape(-1, 3), out_uv, tex)
