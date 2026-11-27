"""Gaussian splats: PLY -> .splat packing, placement following, training data from a phone capture, import API."""

import io
import json
import zipfile

import numpy as np
import pytest


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    mp = pytest.MonkeyPatch()
    mp.setenv("CLOVEAR_DATA_DIR", str(tmp_path_factory.mktemp("splats") / "data"))
    import importlib

    from app import config

    importlib.reload(config)
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as c:
        yield c
    mp.undo()


def _gaussian_ply(path, rows):
    names = ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2", "opacity",
             "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"]
    data = np.array([[r.get(n, 0.0) for n in names] for r in rows], dtype="<f4")
    header = "ply\nformat binary_little_endian 1.0\n" f"element vertex {len(rows)}\n"
    header += "".join(f"property float {n}\n" for n in names) + "end_header\n"
    path.write_bytes(header.encode() + data.tobytes())


def test_ply_to_splat_packs_and_orders(tmp_path):
    from app.splats import ply_to_splat

    small = {"x": 1, "y": 2, "z": 3, "opacity": 0.0, "scale_0": -3, "scale_1": -3, "scale_2": -3, "rot_0": 2.0}
    big = {"x": -1, "opacity": 4.0, "scale_0": 0, "scale_1": 0, "scale_2": 0, "f_dc_0": 1.0, "rot_0": 0.0, "rot_1": 1.0}
    hidden = {"opacity": -20.0, "rot_0": 1.0}  # fully transparent: dropped
    _gaussian_ply(tmp_path / "s.ply", [small, big, hidden])
    n = ply_to_splat(tmp_path / "s.ply", tmp_path / "s.splat")
    assert n == 2
    raw = (tmp_path / "s.splat").read_bytes()
    assert len(raw) == 2 * 32
    rec = np.frombuffer(raw, dtype=[("p", "<f4", 3), ("s", "<f4", 3), ("c", "u1", 4), ("r", "u1", 4)])
    # The large, opaque one first.
    assert rec["p"][0].tolist() == [-1, 0, 0]
    assert np.allclose(rec["s"][0], 1.0)
    assert rec["c"][0][0] == int(np.clip((0.5 + 0.28209479177387814) * 255, 0, 255))  # f_dc_0 = 1
    assert rec["c"][0][3] == int(255 / (1 + np.exp(-4)))
    assert rec["r"][0].tolist() == [128, 255, 128, 128]  # q = (w 0, x 1, y 0, z 0)
    # Rotation normalised: (2, 0, 0, 0) -> w = 1.
    assert rec["r"][1].tolist() == [255, 128, 128, 128]
    assert np.allclose(rec["s"][1], np.exp(-3))
    assert rec["c"][1][3] == 127  # sigmoid(0) = 0.5


def test_display_matrix_follows_a_later_map_move():
    from app.splats import display_matrix

    meta = {"matrix": np.eye(4).reshape(-1).tolist(), "placement": {"tx": 1.0}}
    m = np.array(display_matrix(meta, {"tx": 3.0, "yaw": 90})).reshape(4, 4)
    # The splat was stored when the map sat at tx=1; now the map is turned 90 deg and at tx=3.
    p = m @ np.array([0, 0, 0, 1.0])
    # Undo the old move (origin -> x = -1), turn 90 deg about y (x = -1 -> z = +1), then move to tx = 3.
    assert np.allclose(p[:3], [3, 0, 1], atol=1e-6)
    q = m @ np.array([0, 0, 1, 1.0])  # (-1, 0, 1) after undoing -> turned to (1, 0, 1) -> + (3, 0, 0)
    assert np.allclose(q[:3], [4, 0, 1], atol=1e-6)


def _capture_map(n_frames=12, placement=None, with_poses_file=False, solid=None, cloud=None):
    """A processed phone-scan map on disk: capture.zip, pointcloud.pcd, stats (no real processing)."""
    from PIL import Image

    from app.db import session_scope
    from app.models import Map, MapVersion
    from app.pipeline.exports import write_pcd
    from app.pipeline.run import version_dir

    frames, buf = [], io.BytesIO()
    rng = np.random.default_rng(1)
    with zipfile.ZipFile(buf, "w") as z:
        for i in range(n_frames):
            px = np.full((64, 36, 3), solid, np.uint8) if solid else (rng.random((64, 36, 3)) * 255).astype(np.uint8)
            img = Image.fromarray(px)  # 36 x 64 like a 360x640 phone frame
            b = io.BytesIO()
            img.save(b, "PNG")
            z.writestr(f"rgb/{i}.jpg", b.getvalue())
            # WebXR camera-to-world, column-major: camera at x = i/10, looking down -z.
            pose = np.eye(4)
            pose[0, 3] = i / 10
            frames.append({"i": i, "rgb": f"rgb/{i}.jpg", "depth": f"depth/{i}.bin", "depthWidth": 16, "depthHeight": 28,
                           "fx": 20.0, "fy": 20.0, "cx": 8.0, "cy": 14.0, "rgbWidth": 36, "rgbHeight": 64, "t": i * 100,
                           "pose": pose.T.reshape(-1).tolist()})
        z.writestr("capture.json", json.dumps({"version": 1, "frames": frames}))
    stats = {"frames": n_frames, **({"placement": placement} if placement else {})}
    with session_scope() as s:
        m = Map(name="Scan", source_type="capture", active_version=1, status="ready", placement_json=json.dumps(placement or {}))
        s.add(m)
        s.commit()
        s.refresh(m)
        s.add(MapVersion(map_id=m.id, version=1, source_file="capture.zip", status="ready", stats_json=json.dumps(stats)))
        s.commit()
        d = version_dir(m.id, 1)
        (d / "source").mkdir(parents=True)
        (d / "source" / "capture.zip").write_bytes(buf.getvalue())
        write_pcd(rng.random((500, 3)) if cloud is None else cloud, None, d / "pointcloud.pcd")
        if with_poses_file:  # corrected poses: shifted 5 cm up compared with the raw ones
            gl_to_cv = np.diag([1.0, -1.0, -1.0, 1.0])
            fr = []
            for f in frames:
                T = np.array(f["pose"]).reshape(4, 4).T @ gl_to_cv
                T[1, 3] += 0.05
                fr.append({"rgb": f["rgb"], "T": T.tolist()})
            (d / "camera_poses.json").write_text(json.dumps({"frames": fr}))
        return m.id, stats


def test_build_dataset_from_capture(client, tmp_path):
    from app.pipeline.geometry import placement_matrix
    from app.splats import build_dataset

    placement = {"tx": 2.0, "yaw": 90.0}
    map_id, stats = _capture_map(placement=placement)
    cfg = {"frames": 6, "max_side": 32}
    info = build_dataset(map_id, 1, stats, "capture.zip", tmp_path, cfg, lambda p, m: None)
    assert info["frames"] == 6 and info["of"] == 12 and info["corrected_poses"] is False
    t = json.loads((tmp_path / "ns" / "transforms.json").read_text())
    assert t["camera_model"] == "OPENCV" and t["ply_file_path"] == "points.ply"
    assert len(t["frames"]) == 6
    f0 = t["frames"][0]
    # Resized from 36 x 64 to fit 32 px; intrinsics scaled from the 16 x 28 depth grid to that image.
    assert (f0["w"], f0["h"]) == (18, 32)
    assert f0["fl_x"] == pytest.approx(20 * 18 / 16) and f0["cy"] == pytest.approx(14 * 32 / 28)
    # nerfstudio wants OpenGL camera-to-world: exactly the WebXR pose, moved by the map placement.
    k = int(f0["file_path"][7:12])
    assert (tmp_path / "ns" / f0["file_path"]).exists()
    pose = np.eye(4)
    xs = sorted({round(np.array(fr["transform_matrix"])[2, 3], 6) for fr in t["frames"]})
    assert len(xs) == 6  # spread over the walk
    first_x = np.linalg.inv(placement_matrix(placement)) @ np.array(f0["transform_matrix"])
    pose[0, 3] = first_x[0, 3]
    assert np.allclose(first_x, pose, atol=1e-6)
    ply = (tmp_path / "ns" / "points.ply").read_bytes()
    assert ply.startswith(b"ply\nformat binary_little_endian 1.0\nelement vertex 500\n")
    assert len(ply.split(b"end_header\n", 1)[1]) == 500 * 15


def test_build_dataset_prefers_corrected_poses(client, tmp_path):
    from app.splats import build_dataset

    map_id, stats = _capture_map(with_poses_file=True)
    info = build_dataset(map_id, 1, stats, "capture.zip", tmp_path, {"frames": 3, "max_side": 64}, lambda p, m: None)
    assert info["corrected_poses"] is True
    t = json.loads((tmp_path / "ns" / "transforms.json").read_text())
    assert all(np.array(f["transform_matrix"])[1, 3] == pytest.approx(0.05) for f in t["frames"])


def test_import_align_and_status(client, tmp_path):
    from app.db import session_scope
    from app.models import Job, Map

    with session_scope() as s:
        m = Map(name="Mesh map", source_type="mesh", active_version=None, status="ready")
        s.add(m)
        s.commit()
        map_id = m.id

    st = client.get(f"/api/maps/{map_id}/splat").json()
    assert st["trainable"] is False and st["reason"] and st["splat"] is None
    assert set(st["presets"]) == {"fast", "balanced", "best"}
    assert client.post(f"/api/maps/{map_id}/splat/train", json={"preset": "fast"}).status_code == 400

    assert client.post(f"/api/maps/{map_id}/splat/import", files={"file": ("a.txt", b"x")}).status_code == 400
    assert client.post(f"/api/maps/{map_id}/splat/import", files={"file": ("a.ply", b"nope")}).status_code == 400
    _gaussian_ply(tmp_path / "room.ply", [{"opacity": 2.0, "rot_0": 1.0}])
    r = client.post(f"/api/maps/{map_id}/splat/import", files={"file": ("room.ply", (tmp_path / "room.ply").read_bytes())})
    assert r.status_code == 200, r.text
    sp = r.json()["splat"]
    assert sp["source"] == "imported" and sp["file"] == "import.ply" and sp["format"] == "ply"
    assert sp["display_matrix"] == np.eye(4).reshape(-1).tolist()
    got = client.get(f"/api/maps/{map_id}/splat/file/import.ply")
    assert got.status_code == 200 and got.content == (tmp_path / "room.ply").read_bytes()
    assert client.get(f"/api/maps/{map_id}/splat/file/meta.json").status_code == 404

    moved = np.eye(4)
    moved[:3, 3] = [1, 2, 3]
    r = client.put(f"/api/maps/{map_id}/splat/transform", json={"matrix": moved.reshape(-1).tolist()})
    assert r.json()["splat"]["display_matrix"] == moved.reshape(-1).tolist()

    # A running splat job is not the map's processing job.
    with session_scope() as s:
        s.add(Job(map_id=map_id, version=1, kind="splat", status="running"))
        s.commit()
    assert client.get(f"/api/maps/{map_id}").json()["job"] is None
    assert client.get(f"/api/maps/{map_id}/splat").json()["job"]["kind"] == "splat"

    assert client.delete(f"/api/maps/{map_id}/splat").json()["splat"] is None


def test_starting_points_take_colour_from_the_photos(client, tmp_path):
    from app.splats import build_dataset

    # Two points in front of the cameras (they look down -z), one behind them: that one stays grey.
    cloud = np.array([[0.5, 0.0, -2.0], [0.2, 0.1, -3.0], [0.5, 0.0, 2.0]])
    map_id, stats = _capture_map(solid=(200, 50, 10), cloud=cloud)
    info = build_dataset(map_id, 1, stats, "capture.zip", tmp_path, {"frames": 4, "max_side": 64}, lambda p, m: None)
    assert info["points"] == 3 and info["points_coloured"] == 2
    body = (tmp_path / "ns" / "points.ply").read_bytes().split(b"end_header\n", 1)[1]
    rec = np.frombuffer(body, dtype=[("p", "<f4", 3), ("c", "u1", 3)])
    by_z = {round(float(p[2])): c.tolist() for p, c in zip(rec["p"], rec["c"])}
    assert by_z[-2] == [200, 50, 10] and by_z[-3] == [200, 50, 10] and by_z[2] == [128, 128, 128]
