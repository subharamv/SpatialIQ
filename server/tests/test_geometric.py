"""Geometric localization: live tracking from a nearby estimate recovers the true AR -> map transform."""

import math

import numpy as np
import pytest
import trimesh

from app.localization import geometric


def _room_mesh(path):
    """L-shaped room with a few boxes: distinctive enough for ICP."""
    parts = [trimesh.creation.box(extents=[10, 0.1, 8])]  # floor (top at y = 0.05)
    parts[0].apply_translation([5, 0, 4])
    for ext, pos in [([10, 2.8, 0.1], [5, 1.4, 0]), ([0.1, 2.8, 8], [0, 1.4, 4]), ([6, 2.8, 0.1], [7, 1.4, 8]),
                     ([0.1, 2.8, 4], [10, 1.4, 2]), ([4, 2.8, 0.1], [2, 1.4, 4]), ([0.1, 2.8, 4], [4, 1.4, 6]),
                     ([1.4, 0.75, 0.7], [2, 0.38, 1.5]), ([0.5, 1.2, 0.5], [8, 0.6, 3]), ([1.8, 1.0, 0.6], [6, 0.5, 6.5])]:
        b = trimesh.creation.box(extents=ext)
        b.apply_translation(pos)
        parts.append(b)
    mesh = trimesh.util.concatenate(parts)
    mesh.export(path)
    return mesh


def _yaw(deg, t=(0, 0, 0)):
    a = math.radians(deg)
    T = np.eye(4)
    T[:3, :3] = [[math.cos(a), 0, math.sin(a)], [0, 1, 0], [-math.sin(a), 0, math.cos(a)]]
    T[:3, 3] = t
    return T


def test_level_keeps_pivot_and_drops_tilt():
    T = _yaw(30, (1, 2, 3))
    tilt = np.eye(4)
    tilt[:3, :3] = trimesh.transformations.rotation_matrix(0.05, [1, 0, 0])[:3, :3]
    pivot = np.array([2.0, 1.0, -1.0])
    L = geometric.level(T @ tilt, pivot)
    assert np.allclose(L[:3, 1], [0, 1, 0], atol=1e-9)  # no tilt left
    np.testing.assert_allclose(L[:3, :3] @ pivot + L[:3, 3], (T @ tilt @ np.append(pivot, 1))[:3], atol=1e-9)


@pytest.mark.parametrize("seed", [0, 1, 2])
def test_tracking_recovers_pose(tmp_path, seed):
    rng = np.random.default_rng(seed)
    path = tmp_path / "room.glb"
    mesh = _room_mesh(path)
    # What the phone sees: surfaces within 3.5 m of a spot inside the room, with 2 cm depth noise.
    pts = mesh.sample(200_000)
    eye = np.array([3.0, 1.4, 2.0])
    pts = pts[np.linalg.norm(pts - eye, axis=1) < 3.5]
    pts = pts + rng.normal(0, 0.02, pts.shape)
    D = _yaw(rng.uniform(-180, 180))  # map -> AR session
    D[:3, 3] = -D[:3, :3] @ np.array([3.0, 0.05, 2.0]) + [rng.uniform(-3, 3), 0, rng.uniform(-3, 3)]
    pts_ar = pts @ D[:3, :3].T + D[:3, 3]
    c = pts_ar.mean(0)
    P = _yaw(6)
    P[:3, 3] = c - P[:3, :3] @ c + [0.25, 0, -0.2]  # current estimate: 6 deg and 0.3 m off
    r = geometric.localize(path, (f"room-{seed}", 1), pts_ar, np.linalg.inv(D) @ P, [0.05])
    assert r["ok"], r
    err = np.array(r["T_map_ar"]).reshape(4, 4).T @ D
    user_err = np.linalg.norm((err @ np.array([3.0, 0.05, 2.0, 1]))[:3] - [3.0, 0.05, 2.0])
    assert user_err < 0.05
