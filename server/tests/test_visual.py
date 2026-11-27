"""Visual localization on a synthetic room: textured wall and floor rendered from known cameras.

Keyframes build the feature database; a new view must then be located in the map, given only its
image and the phone's AR camera pose (AR frame = map frame moved and turned)."""

import math

import numpy as np

W, H = 640, 480
K = np.array([[500.0, 0, W / 2], [0, 500.0, H / 2], [0, 0, 1]])
GL_TO_CV = np.diag([1.0, -1.0, -1.0, 1.0])


def _texture(seed: int, w: int = 1600, h: int = 800) -> np.ndarray:
    import cv2

    rng = np.random.default_rng(seed)
    img = np.full((h, w), 200, np.uint8)
    for _ in range(900):  # posters, frames, furniture edges: lots of corners
        x, y = int(rng.integers(0, w)), int(rng.integers(0, h))
        sx, sy = int(rng.integers(8, 70)), int(rng.integers(8, 70))
        cv2.rectangle(img, (x, y), (x + sx, y + sy), int(rng.integers(0, 255)), -1)
    return cv2.GaussianBlur(img, (3, 3), 0)


def _cam(x: float, y: float, z: float, yaw_deg: float) -> np.ndarray:
    """OpenCV camera-to-map looking towards +z, turned by yaw about +Y."""
    a = math.radians(yaw_deg)
    ry = np.array([[math.cos(a), 0, math.sin(a)], [0, 1, 0], [-math.sin(a), 0, math.cos(a)]])
    T = np.eye(4)
    T[:3, :3] = ry @ np.diag([-1.0, -1.0, 1.0])
    T[:3, 3] = [x, y, z]
    return T


def _render(T_wc: np.ndarray, tex: np.ndarray, floor: np.ndarray):
    """Image and depth (160 x 120) of a wall at z = 4 (x -4..4, y 0..3) and a floor y = 0 (z 0..4)."""
    import cv2

    T_cw = np.linalg.inv(T_wc)
    R, t = T_cw[:3, :3], T_cw[:3, 3]
    img = np.zeros((H, W), np.uint8)
    # plane point P = M @ (u, v, 1) for texture pixel (u, v)
    planes = [
        (tex, np.array([[8 / tex.shape[1], 0, -4], [0, -3 / tex.shape[0], 3], [0, 0, 4]])),
        (floor, np.array([[8 / floor.shape[1], 0, -4], [0, 0, 0], [0, 4 / floor.shape[0], 0]])),
    ]
    depth = np.zeros((120, 160), np.float32)
    for src, M in planes:
        Hm = K @ (R @ M + np.outer(t, [0, 0, 1]))
        warped = cv2.warpPerspective(src, Hm, (W, H), flags=cv2.INTER_LINEAR, borderValue=0)
        mask = cv2.warpPerspective(np.full(src.shape, 255, np.uint8), Hm, (W, H), borderValue=0) > 0
        img[mask] = warped[mask]
    # depth by ray casting both planes (nearest hit)
    j, i = np.mgrid[0:120, 0:160]
    d_cam = np.stack([((i + 0.5) * 4 - K[0, 2]) / K[0, 0], ((j + 0.5) * 4 - K[1, 2]) / K[1, 1], np.ones_like(i, float)], -1)
    d_w = d_cam @ T_wc[:3, :3].T
    o = T_wc[:3, 3]
    best = np.full((120, 160), np.inf)
    with np.errstate(divide="ignore", invalid="ignore"):
        tw = (4 - o[2]) / d_w[..., 2]
        pw = o + d_w * tw[..., None]
        okw = (tw > 0) & (np.abs(pw[..., 0]) < 4) & (pw[..., 1] > 0) & (pw[..., 1] < 3)
        best = np.where(okw, tw, best)
        tf = (0 - o[1]) / d_w[..., 1]
        pf = o + d_w * tf[..., None]
        okf = (tf > 0) & (np.abs(pf[..., 0]) < 4) & (pf[..., 2] > 0) & (pf[..., 2] < 4)
        best = np.where(okf & (tf < best), tf, best)
    depth = np.where(np.isfinite(best) & (best < 6), best, 0).astype(np.float32)  # d_cam z = 1, so t = depth
    return np.stack([img] * 3, -1), depth


def test_visual_localization_recovers_pose(tmp_path):
    from app.localization import visual

    tex, floor = _texture(1), _texture(2, 1600, 800)
    views = []
    for x in (-1.2, -0.6, 0.0, 0.6, 1.2):
        for yaw in (-15, 0, 15):
            T = _cam(x, 1.4, 0.2, yaw)
            img, depth = _render(T, tex, floor)
            views.append(visual.KeyView(img, K, depth, T))
    db = tmp_path / "features.npz"
    summary = visual.build_feature_db(views, len(views), db)
    assert summary["keyframes"] == len(views) and summary["points"] > 2000

    # A new view between the keyframes; the phone's AR frame is the map moved (2, 0, -1) and turned 30 deg.
    T_map_cam_cv = _cam(0.35, 1.3, 0.5, 8)
    img, _ = _render(T_map_cam_cv, tex, floor)
    a = math.radians(30)
    T_map_ar = np.eye(4)
    T_map_ar[:3, :3] = [[math.cos(a), 0, math.sin(a)], [0, 1, 0], [-math.sin(a), 0, math.cos(a)]]
    T_map_ar[:3, 3] = [2, 0, -1]
    T_ar_cam = np.linalg.inv(T_map_ar) @ T_map_cam_cv @ GL_TO_CV

    r = visual.localize(db, ("m", 1), img, K, T_ar_cam)
    assert r["ok"], r
    got = np.array(r["T_map_ar"]).reshape(4, 4).T
    assert np.linalg.norm(got[:3, 3] - T_map_ar[:3, 3]) < 0.05
    dyaw = math.degrees(math.acos(np.clip((np.trace(got[:3, :3].T @ T_map_ar[:3, :3]) - 1) / 2, -1, 1)))
    assert dyaw < 1.0
    assert r["confidence"] > 0.3 and r["tilt_deg"] < 2


def test_visual_localization_rejects_unknown_place(tmp_path):
    from app.localization import visual

    tex, floor = _texture(1), _texture(2, 1600, 800)
    T = _cam(0, 1.4, 0.2, 0)
    img, depth = _render(T, tex, floor)
    db = tmp_path / "features.npz"
    visual.build_feature_db([visual.KeyView(img, K, depth, T)], 1, db)
    other, _ = _render(T, _texture(7), _texture(8, 1600, 800))  # a different room
    r = visual.localize(db, ("m", 2), other, K, np.eye(4))
    assert not r["ok"] and r["confidence"] == 0


def test_feature_db_moves_with_placement(tmp_path):
    from app.localization import visual
    from app.pipeline.geometry import placement_matrix

    tex, floor = _texture(1), _texture(2, 1600, 800)
    T = _cam(0, 1.4, 0.2, 0)
    img, depth = _render(T, tex, floor)
    db = tmp_path / "features.npz"
    visual.build_feature_db([visual.KeyView(img, K, depth, T)], 1, db)
    before = np.load(db)["points"].copy()
    m = placement_matrix({"ty": 1.0, "yaw": 90})
    visual.transform_feature_db(db, m)
    after = np.load(db)["points"]
    expect = (m @ np.c_[before, np.ones(len(before))].T).T[:, :3]
    assert np.allclose(after, expect, atol=1e-4)
