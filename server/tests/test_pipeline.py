"""End-to-end checks on synthetic rooms: mesh, Z-up mesh, point cloud, and the API."""

import io
import json
import time

import numpy as np
import pytest
import trimesh


def make_room(tmp_path, z_up: bool = False) -> trimesh.Trimesh:
    """Two rooms (6 x 4 m each) joined by a 1 m door, with a table."""
    parts = [trimesh.creation.box((12.2, 0.1, 4.2), trimesh.transformations.translation_matrix((6, -0.05, 2)))]
    def wall(cx, cz, sx, sz):
        parts.append(trimesh.creation.box((sx, 2.6, sz), trimesh.transformations.translation_matrix((cx, 1.3, cz))))
    wall(6, -0.05, 12.2, 0.1)      # south
    wall(6, 4.05, 12.2, 0.1)       # north
    wall(-0.05, 2, 0.1, 4.2)       # west
    wall(12.05, 2, 0.1, 4.2)       # east
    wall(6, 0.75, 0.1, 1.5)        # middle wall, door between z=1.5 and 2.5
    wall(6, 3.25, 0.1, 1.5)
    parts.append(trimesh.creation.box((1.6, 0.05, 0.8), trimesh.transformations.translation_matrix((3, 0.75, 2))))
    mesh = trimesh.util.concatenate(parts)
    if z_up:
        mesh.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, (1, 0, 0)))
    return mesh


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("CLOVEAR_DATA_DIR", str(tmp_path / "data"))
    import importlib

    from app import config

    importlib.reload(config)
    return tmp_path


def _run(env, mesh_path, **kw):
    from app.pipeline import run

    out = run.version_dir("m1", 1) / "source"
    out.mkdir(parents=True, exist_ok=True)
    (out / mesh_path.name).write_bytes(mesh_path.read_bytes())
    msgs = []
    stats = run.process("m1", 1, kw.get("source_type", "mesh"), mesh_path.name, kw.get("up_axis", "auto"), 1.0,
                        lambda p, m: msgs.append((p, m)))
    return stats, run.version_dir("m1", 1)


def test_mesh_pipeline(env):
    p = env / "room.glb"
    make_room(env).export(p)
    stats, out = _run(env, p)
    assert stats["up_axis"] == "y"
    assert len(stats["floors"]) == 1 and abs(stats["floors"][0]["y"]) < 0.05
    assert stats["navmesh"]["ok"] and stats["navmesh"]["triangles"] > 4
    assert (out / "mesh.glb").read_bytes() == p.read_bytes()  # untouched, frame preserved
    assert (out / "navmesh.bin").exists() and (out / "floorplan_0.png").exists()
    # Navmesh must reach both rooms through the door.
    nav = json.loads((out / "navmesh.json").read_text())
    xs = np.array(nav["positions"]).reshape(-1, 3)[:, 0]
    assert xs.min() < 2 and xs.max() > 10


def test_z_up_mesh_is_rotated(env):
    p = env / "room.obj"
    make_room(env, z_up=True).export(p)
    stats, _ = _run(env, p)
    assert stats["up_axis"] == "z"
    assert abs(stats["bounds"]["height_m"] - 2.6) < 0.2


def test_pointcloud_pipeline(env):
    mesh = make_room(env)
    pts, _ = trimesh.sample.sample_surface_even(mesh, 400_000)
    p = env / "room.xyz"
    np.savetxt(p, pts, fmt="%.4f")
    stats, out = _run(env, p, source_type="pointcloud", up_axis="y")
    assert stats["navmesh"]["ok"]
    assert len(stats["floors"]) >= 1


def test_e57_inside_zip(env, monkeypatch):
    """A zipped E57 export (two Z-up scans) is found, streamed in chunks, oriented and processed;
    a decoy mesh is ignored."""
    import zipfile

    import pye57

    from app.pipeline import sources

    monkeypatch.setattr(sources, "E57_CHUNK", 40_000)  # many chunks per scan

    mesh = make_room(env)
    pts, _ = trimesh.sample.sample_surface_even(mesh, 300_000)
    zup = np.stack([pts[:, 0], -pts[:, 2], pts[:, 1]], axis=1)  # Y-up -> Z-up (E57 convention)
    e57_path = env / "site.e57"
    w = pye57.E57(str(e57_path), mode="w")
    for i, part in enumerate(np.array_split(zup, 2)):
        station = np.array([3.0 + 6 * i, -2.0, 1.5])
        local = part - station  # E57 stores points relative to the scanner pose
        w.write_scan_raw(
            {"cartesianX": local[:, 0], "cartesianY": local[:, 1], "cartesianZ": local[:, 2]},
            name=f"scan{i}",
            translation=station,
        )
    w.close()

    z = env / "export.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.write(e57_path, "Project/site.e57")
        zf.writestr("Project/preview.obj", "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n")
        zf.writestr("__MACOSX/._site.e57", "junk")

    stats, out = _run(env, z, source_type="e57")
    assert stats["up_axis"] == "z" and stats["scans"] == 2
    assert len(stats["floors"]) == 1 and abs(stats["floors"][0]["y"]) < 0.1
    assert abs(stats["bounds"]["height_m"] - 2.6) < 0.3
    assert stats["navmesh"]["ok"]


def test_zip_without_supported_file(env, tmp_path):
    import zipfile

    from app.pipeline import sources

    z = tmp_path / "bad.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.writestr("notes.txt", "hello")
    with pytest.raises(ValueError, match="no supported file.*\\.txt"):
        sources.unpack_source(z, tmp_path / "work", "e57")


def test_api_flow(env):
    from fastapi.testclient import TestClient

    from app.main import app

    p = env / "room.glb"
    make_room(env).export(p)
    with TestClient(app) as c:
        r = c.post("/api/maps", data={"name": "Office", "source_type": "mesh"},
                   files={"file": ("room.glb", p.read_bytes(), "model/gltf-binary")})
        assert r.status_code == 200, r.text
        map_id = r.json()["map"]["id"]
        for _ in range(120):
            m = c.get(f"/api/maps/{map_id}").json()
            if m["status"] in ("ready", "failed"):
                break
            time.sleep(0.5)
        assert m["status"] == "ready", m
        assert c.get(f"/api/maps/{map_id}/files/navmesh.bin").status_code == 200

        poi = c.post(f"/api/maps/{map_id}/pois", json={"name": "Meeting room", "x": 9, "y": 0, "z": 2,
                                                       "tags": [" projector ", "Projector", "capacity:  8"]}).json()
        assert poi["tags"] == ["projector", "capacity: 8"]  # trimmed, de-duplicated
        assert c.get(f"/api/maps/{map_id}/pois").json()[0]["id"] == poi["id"]
        r = c.patch(f"/api/pois/{poi['id']}", json={"tags": ["projector", "whiteboard"]})
        assert r.json()["tags"] == ["projector", "whiteboard"]

        a = c.post(f"/api/maps/{map_id}/anchors", json={"label": "Entrance", "x": 0.05, "y": 1.4, "z": 2,
                                                        "qx": 0, "qy": 0.7071068, "qz": 0, "qw": 0.7071068}).json()
        assert a["url"].endswith(f"/ar?map={map_id}&anchor={a['id']}")
        png = c.get(f"/api/anchors/{a['id']}/qr.png")
        assert png.status_code == 200 and png.content[:4] == b"\x89PNG"
        from PIL import Image

        img = Image.open(io.BytesIO(png.content))
        assert abs(img.info["dpi"][0] - 300) < 1

        # Hand-edited route between two POIs.
        lobby = c.post(f"/api/maps/{map_id}/pois", json={"name": "Lobby", "x": 2, "y": 0, "z": 2}).json()
        bad = c.post(f"/api/maps/{map_id}/routes", json={"from_poi": lobby["id"], "to_poi": lobby["id"], "points": [[0, 0, 0], [1, 0, 0]]})
        assert bad.status_code == 400
        route = c.post(f"/api/maps/{map_id}/routes", json={
            "from_poi": lobby["id"], "to_poi": poi["id"], "points": [[2, 0, 2], [6, 0, 2], [9, 0, 2]]}).json()
        assert route["two_way"] and len(route["points"]) == 3
        r = c.patch(f"/api/routes/{route['id']}", json={"points": [[2, 0, 2], [5, 0, 1.8], [6, 0, 2], [9, 0, 2]]})
        assert r.status_code == 200 and len(r.json()["points"]) == 4

        # Move the whole map up 1 m and turn it 90 deg: POIs and routes follow, the map is reprocessed.
        r = c.post(f"/api/maps/{map_id}/placement", json={"tx": 0, "ty": 1, "tz": 0, "yaw": 90})
        assert r.status_code == 200, r.text
        moved = next(p for p in c.get(f"/api/maps/{map_id}/pois").json() if p["id"] == poi["id"])
        assert (round(moved["x"], 6), round(moved["y"], 6), round(moved["z"], 6)) == (2, 1, -9)
        moved_route = c.get(f"/api/maps/{map_id}/routes").json()[0]
        assert [round(v, 6) for v in moved_route["points"][-1]] == [2, 1, -9]

        # Deleting an end POI removes its routes.
        assert c.delete(f"/api/pois/{lobby['id']}").status_code == 200
        assert c.get(f"/api/maps/{map_id}/routes").json() == []
        for _ in range(120):
            m = c.get(f"/api/maps/{map_id}").json()
            if m["active_version"] == 2 or m["error"]:
                break
            time.sleep(0.5)
        assert m["active_version"] == 2, m
        assert abs(m["stats"]["floors"][0]["y"] - 1.0) < 0.05
        assert m["placement"]["yaw"] == 90


def test_transform_and_merge_glb_keep_geometry(env):
    """Placing or merging GLBs edits node transforms only: geometry survives (it used to be re-exported
    through trimesh, which zeroes Draco-compressed vertices)."""
    from app.pipeline import geometry

    room = env / "room.glb"
    make_room(env).export(room)
    lifted = env / "lifted.glb"
    geometry.transform_glb(room, lifted, geometry.placement_matrix({"ty": 1.24, "yaw": 90}))
    b = geometry.load_trimesh(lifted).bounds
    assert abs(b[0][1] - (-0.1 + 1.24)) < 1e-3  # floor slab bottom moved up
    assert abs((b[1][0] - b[0][0]) - 4.2) < 1e-3  # 12.2 x 4.2 room turned 90 deg

    merged = env / "merged.glb"
    geometry.merge_glbs([(room, np.eye(4)), (room, geometry.placement_matrix({"tx": 20}))], merged)
    m = geometry.load_trimesh(merged)
    assert len(m.faces) == 2 * len(geometry.load_trimesh(room).faces)
    assert abs(m.bounds[1][0] - (12.1 + 20)) < 1e-3


def test_placement_pitch_roll_order():
    from app.pipeline import geometry

    m = geometry.placement_matrix({"yaw": 90, "pitch": 90})
    # R = Ry(90) Rx(90): +Z -> (Rx) -Y -> (Ry) -Y ; +Y -> (Rx) +Z -> (Ry) +X
    assert np.allclose(m[:3, :3] @ [0, 0, 1], [0, -1, 0], atol=1e-9)
    assert np.allclose(m[:3, :3] @ [0, 1, 0], [1, 0, 0], atol=1e-9)
    assert not geometry.is_identity_placement({"roll": 1})


def test_nav_edit_geometry_orientation():
    from app.pipeline import geometry, run

    v, f = run.nav_edit_geometry([
        {"mode": "floor", "y": 0, "radius": 0.5, "points": [[0, 0], [2, 0]]},
        {"mode": "block", "y": 0, "radius": 0.5, "points": [[5, 5]]},
    ])
    normals, _ = geometry.face_normals_areas(v, f)
    floor = v[f[:, 0]][:, 1] < 0.5
    assert (normals[floor][:, 1] > 0.99).all()  # walkable, facing up
    assert (normals[~floor][:, 1] < -0.99).all()  # low ceiling, facing down
    assert np.allclose(v[f[~floor].ravel()][:, 1], 1.0)


def test_floor_paint_bridges_a_gap(env):
    """Two floor slabs 1.5 m apart are separate walkable islands until the gap is painted."""
    from app.pipeline import run

    slabs = trimesh.util.concatenate([
        trimesh.creation.box((4, 0.1, 4), trimesh.transformations.translation_matrix((0, -0.05, 0))),
        trimesh.creation.box((4, 0.1, 4), trimesh.transformations.translation_matrix((5.5, -0.05, 0))),
    ])
    p = env / "slabs.glb"
    slabs.export(p)
    _, out = _run(env, p)

    def islands():
        nav = json.loads((out / "navmesh.json").read_text())
        v = np.array(nav["positions"]).reshape(-1, 3)
        idx = np.array(nav["indices"]).reshape(-1, 3)
        return trimesh.graph.connected_components(trimesh.graph.face_adjacency(idx), nodes=np.arange(len(idx)), min_len=1), v

    before, _ = islands()
    assert len(before) >= 2
    run.rebuild_navmesh("m1", 1, lambda *a: None, [{"mode": "floor", "y": 0, "radius": 0.8, "points": [[1.5, 0], [4, 0]]}])
    nav = json.loads((out / "navmesh.json").read_text())
    xs = np.array(nav["positions"]).reshape(-1, 3)[:, 0]
    assert ((xs > 2.2) & (xs < 3.3)).any()  # the gap is walkable now
    assert json.loads((out / "stats.json").read_text())["navmesh"]["edits"] == 1


def test_api_merge_and_nav_edits(env):
    from fastapi.testclient import TestClient

    from app.main import app

    p = env / "room.glb"
    make_room(env).export(p)

    def wait(c, map_id, version):
        for _ in range(240):
            m = c.get(f"/api/maps/{map_id}").json()
            if (m["active_version"] >= version and m["status"] == "ready" and m["job"]["status"] == "done") or m["error"]:
                return m
            time.sleep(0.5)
        return m

    with TestClient(app) as c:
        ids = []
        for name in ("Wing A", "Wing B"):
            r = c.post("/api/maps", data={"name": name, "source_type": "mesh"},
                       files={"file": ("room.glb", p.read_bytes(), "model/gltf-binary")})
            ids.append(r.json()["map"]["id"])
        a, b = ids
        assert wait(c, a, 1)["status"] == "ready" and wait(c, b, 1)["status"] == "ready"
        c.post(f"/api/maps/{b}/pois", json={"name": "Kitchen", "x": 1, "y": 0, "z": 1})

        r = c.post(f"/api/maps/{a}/merge", json={"parts": [{"map_id": b, "placement": {"tx": 0, "tz": 4.3}}]})
        assert r.status_code == 200, r.text
        m = wait(c, a, 2)
        assert m["active_version"] == 2, m
        assert m["stats"]["merged"] == ["Wing A", "Wing B"]
        assert abs(m["stats"]["bounds"]["max"][2] - (4.1 + 4.3)) < 0.05
        kitchen = c.get(f"/api/maps/{a}/pois").json()[0]
        assert (kitchen["x"], kitchen["z"]) == (1, 5.3)

        r = c.put(f"/api/maps/{a}/nav-edits", json={"edits": [{"mode": "block", "y": 0, "radius": 0.6, "points": [[3, 2], [4, 2]]}]})
        assert r.status_code == 200 and r.json()["job"]["kind"] == "navmesh"
        for _ in range(120):
            m = c.get(f"/api/maps/{a}").json()
            if m["job"]["status"] in ("done", "failed"):
                break
            time.sleep(0.5)
        assert m["job"]["status"] == "done" and m["active_version"] == 2
        assert m["stats"]["navmesh"]["edits"] == 1 and m["nav_edits"][0]["mode"] == "block"
        assert c.put(f"/api/maps/{a}/nav-edits", json={"edits": [{"mode": "x", "y": 0, "points": [[0, 0]]}]}).status_code == 400


def _scanned_room(env) -> trimesh.Trimesh:
    """The two-room test mesh with scan-sized triangles (edits keep or drop whole triangles by their centre)."""
    room = make_room(env)
    v, f = trimesh.remesh.subdivide_to_size(room.vertices, room.faces, max_edge=0.25)
    return trimesh.Trimesh(v, f, process=False)


def _room_with_noise(env):
    """The scanned room plus a small floating blob (scan noise) above the table."""
    noise = trimesh.creation.icosphere(subdivisions=1, radius=0.1)
    noise.apply_translation((3, 1.8, 2))
    return trimesh.util.concatenate([_scanned_room(env), noise])


def test_mesh_edits_chop_erase_floaters(env):
    from app.pipeline import geometry

    src = env / "noisy.glb"
    _room_with_noise(env).export(src)
    base = geometry.load_trimesh(src)
    n = len(base.faces)

    # Chop: keep the west room only (x <= 6).
    out = env / "west.glb"
    info = geometry.edit_glb(src, out, [{"op": "box", "mode": "keep", "min": [-1, -1, -1], "max": [6, 3, 5]}])
    west = geometry.load_trimesh(out)
    assert info["triangles_before"] == n and len(west.faces) == n - info["triangles_removed"]
    assert 5.8 <= west.bounds[1][0] <= 6.3

    # Remove inside a box: the noise blob goes, the rest stays.
    out = env / "nonoise.glb"
    geometry.edit_glb(src, out, [{"op": "box", "mode": "remove", "min": [2.8, 1.6, 1.8], "max": [3.2, 2.0, 2.2]}])
    assert len(geometry.load_trimesh(out).faces) == len(_scanned_room(env).faces)

    # Eraser stroke over the blob.
    out = env / "erased.glb"
    geometry.edit_glb(src, out, [{"op": "erase", "radius": 0.15, "points": [[3, 1.8, 2]]}])
    assert len(geometry.load_trimesh(out).faces) == len(_scanned_room(env).faces)

    # Floater cleanup: the 0.13 m2 blob is removed, the room is kept.
    out = env / "clean.glb"
    info = geometry.edit_glb(src, out, [{"op": "floaters", "min_area": 0.5}])
    assert info["triangles_removed"] == n - len(_scanned_room(env).faces)

    with pytest.raises(ValueError, match="whole model"):
        geometry.edit_glb(src, env / "none.glb", [{"op": "box", "mode": "keep", "min": [50, 50, 50], "max": [51, 51, 51]}])


def test_api_mesh_edits_reprocess(env):
    from fastapi.testclient import TestClient

    from app.main import app

    p = env / "noisy.glb"
    _room_with_noise(env).export(p)
    with TestClient(app) as c:
        map_id = c.post("/api/maps", data={"name": "Noisy", "source_type": "mesh"},
                        files={"file": ("noisy.glb", p.read_bytes(), "model/gltf-binary")}).json()["map"]["id"]

        def wait(version):
            for _ in range(240):
                m = c.get(f"/api/maps/{map_id}").json()
                if (m["active_version"] >= version and m["job"]["status"] == "done") or m["error"]:
                    return m
                time.sleep(0.5)
            return m

        before = wait(1)["stats"]["triangles"]
        bad = c.put(f"/api/maps/{map_id}/mesh-edits", json={"edits": [{"op": "box", "mode": "keep", "min": [1, 0, 0], "max": [0, 1, 1]}]})
        assert bad.status_code == 400
        r = c.put(f"/api/maps/{map_id}/mesh-edits", json={"edits": [
            {"op": "floaters", "min_area": 0.5},
            {"op": "box", "mode": "keep", "min": [-1, -1, -1], "max": [6, 3, 5]},
        ]})
        assert r.status_code == 200, r.text
        m = wait(2)
        assert m["active_version"] == 2, m
        assert m["stats"]["triangles"] < before and m["stats"]["mesh_edits"]["count"] == 2
        assert m["stats"]["bounds"]["max"][0] <= 6.3
        # Removing the edits brings everything back (the source upload was never changed).
        c.put(f"/api/maps/{map_id}/mesh-edits", json={"edits": []})
        assert wait(3)["stats"]["triangles"] == before


def test_duplicate_upload_reuses_map(env):
    """A double tap on Finish used to upload and process the same scan several times."""
    from fastapi.testclient import TestClient

    from app.main import app

    p = env / "room.glb"
    make_room(env).export(p)
    with TestClient(app) as c:
        post = lambda name: c.post("/api/maps", data={"name": name, "source_type": "mesh"},
                                   files={"file": ("room.glb", p.read_bytes(), "model/gltf-binary")}).json()
        first, again = post("Double tap"), post("Double tap")
        assert again["duplicate"] and again["map"]["id"] == first["map"]["id"]
        assert [m["name"] for m in c.get("/api/maps").json()].count("Double tap") == 1
        # The same file under another name is a new map on purpose (e.g. two wings to merge later).
        other = post("Second wing")
        assert other["map"]["id"] != first["map"]["id"] and "duplicate" not in other
