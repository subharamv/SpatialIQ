"""Live snaps API: capture upload (image, pose, depth, cloud), listing, labels, YOLO export, delete."""

import io
import json
import zipfile

import numpy as np
import pytest
from PIL import Image


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    mp = pytest.MonkeyPatch()
    mp.setenv("CLOVEAR_DATA_DIR", str(tmp_path_factory.mktemp("snaps") / "data"))
    import importlib

    from app import config

    importlib.reload(config)
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as c:
        yield c
    mp.undo()


def _jpg(w=360, h=640) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (w, h), (120, 130, 140)).save(buf, "JPEG")
    return buf.getvalue()


def _map(c) -> str:
    r = c.post("/api/maps", data={"name": "Home", "source_type": "mesh"},
               files={"file": ("room.glb", b"not processed in this test", "model/gltf-binary")})
    assert r.status_code == 200, r.text
    return r.json()["map"]["id"]


def _meta(**kw):
    return json.dumps({"K": [300, 300, 180, 320], "width": 360, "height": 640, "camera": np.eye(4).ravel().tolist(),
                       "T_map_ar": None, "localized_by": "none", "burst": "b1", "index": 0, "note": "sync",
                       "depth_size": [16, 28], "secret": "dropped", **kw})


def test_snap_roundtrip(client):
    mid = _map(client)
    depth = np.full(16 * 28, 1.5, np.float32).tobytes()
    cloud = np.random.default_rng(0).random((900, 3)).astype(np.float32).tobytes()
    r = client.post(f"/api/maps/{mid}/snaps", data={"meta": _meta()},
                    files={"image": ("i.jpg", _jpg(), "image/jpeg"), "depth": ("d.bin", depth), "cloud": ("c.bin", cloud)})
    assert r.status_code == 200, r.text
    snap = r.json()
    assert snap["has_depth"] and snap["cloud_points"] == 900 and "secret" not in snap
    sid = snap["id"]

    listed = client.get(f"/api/maps/{mid}/snaps").json()
    assert [s["id"] for s in listed["snaps"]] == [sid] and "sewing machine" in listed["classes"]
    assert client.get(f"/api/maps/{mid}/snaps/{sid}/image.jpg").content[:2] == b"\xff\xd8"

    boxes = [{"cls": "Ceiling Fan", "box": [10, 20, 100, 50], "score": 0.4, "source": "auto", "ok": True},
             {"cls": "door", "box": [0, 0, 0.5, 9]},  # too small: dropped
             {"cls": "router", "box": [200, 300, 40, 30], "source": "auto"}]
    saved = client.put(f"/api/maps/{mid}/snaps/{sid}/labels", json=boxes).json()
    assert [b["cls"] for b in saved] == ["ceiling fan", "router"] and saved[1]["ok"] is False
    assert client.get(f"/api/maps/{mid}/snaps").json()["snaps"][0]["labels_reviewed"] == 1

    z = zipfile.ZipFile(io.BytesIO(client.get(f"/api/maps/{mid}/snaps/export.zip").content))
    names = z.read("classes.txt").decode().split("\n")
    line = z.read(f"labels/{sid}.txt").decode().strip().split("\n")
    assert len(line) == 1  # only the checked box
    c, cx, cy, w, h = line[0].split()
    assert names[int(c)] == "ceiling fan"
    assert abs(float(cx) - 60 / 360) < 1e-4 and abs(float(cy) - 45 / 640) < 1e-4 and abs(float(w) - 100 / 360) < 1e-4

    assert client.delete(f"/api/maps/{mid}/snaps/{sid}").status_code == 200
    assert client.get(f"/api/maps/{mid}/snaps").json()["snaps"] == []
    assert client.get(f"/api/maps/{mid}/snaps/{sid}/image.jpg").status_code == 404


def test_snap_rejects_bad_input(client):
    mid = _map(client)
    img = {"image": ("i.jpg", _jpg(), "image/jpeg")}
    assert client.post(f"/api/maps/{mid}/snaps", data={"meta": "{}"}, files=img).status_code == 400
    bad_depth = {**img, "depth": ("d.bin", b"\0" * 12)}
    assert client.post(f"/api/maps/{mid}/snaps", data={"meta": _meta()}, files=bad_depth).status_code == 400
    from app import snaps

    for bad in ("..", "../../etc", "a/b", "short"):
        with pytest.raises(KeyError):
            snaps.snap_dir(mid, bad)


def test_bench_pose_error():
    from app.localization.bench import pose_error

    ref = np.eye(4)
    a = np.eye(4)
    a[:3, 3] = [0.3, 0, 0.4]
    c, s = np.cos(np.radians(10)), np.sin(np.radians(10))
    a[:3, :3] = [[c, 0, s], [0, 1, 0], [-s, 0, c]]
    e, deg = pose_error(a, ref, np.zeros(3))
    assert abs(e - 0.5) < 1e-9 and abs(deg - 10) < 1e-6
