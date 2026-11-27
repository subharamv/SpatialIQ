"""Deleting map versions: files removed, guards for the active / only / processing version, numbers never reused."""

import pytest


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    mp = pytest.MonkeyPatch()
    mp.setenv("CLOVEAR_DATA_DIR", str(tmp_path_factory.mktemp("versions") / "data"))
    import importlib

    from app import config

    importlib.reload(config)
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as c:
        yield c
    mp.undo()


def _setup(statuses: dict[int, str], active: int):
    """A map with versions in the given states and their folders on disk (no processing involved)."""
    from sqlmodel import select

    from app.db import session_scope
    from app.models import Job, Map, MapVersion
    from app.pipeline.run import version_dir

    with session_scope() as s:
        m = Map(name="Versions", source_type="mesh", active_version=active, status="ready")
        s.add(m)
        s.commit()
        s.refresh(m)
        for v, st in statuses.items():
            s.add(MapVersion(map_id=m.id, version=v, source_file="room.glb", status=st))
            d = version_dir(m.id, v)
            (d / "source").mkdir(parents=True)
            (d / "source" / "room.glb").write_bytes(b"x" * 1000)
            (d / "mesh.glb").write_bytes(b"y" * 500)
            if st == "processing":
                s.add(Job(map_id=m.id, version=v, kind="process", status="running"))
        s.commit()
        assert len(s.exec(select(MapVersion).where(MapVersion.map_id == m.id)).all()) == len(statuses)
        return m.id


def test_delete_version_removes_files_and_hides_it(client):
    from app.pipeline.run import version_dir

    mid = _setup({1: "ready", 2: "failed", 3: "ready"}, active=3)
    r = client.delete(f"/api/maps/{mid}/versions/2")
    assert r.status_code == 200, r.text
    assert r.json()["freed_bytes"] == 1500
    assert not version_dir(mid, 2).exists()
    assert [v["version"] for v in r.json()["map"]["versions"]] == [3, 1]
    assert client.delete(f"/api/maps/{mid}/versions/2").status_code == 404


def test_delete_guards(client):
    mid = _setup({1: "ready", 2: "processing", 3: "ready"}, active=3)
    assert "active version" in client.delete(f"/api/maps/{mid}/versions/3").json()["detail"]
    assert "still processing" in client.delete(f"/api/maps/{mid}/versions/2").json()["detail"]
    assert client.delete(f"/api/maps/{mid}/versions/9").status_code == 404
    solo = _setup({1: "ready"}, active=0)
    assert "only version" in client.delete(f"/api/maps/{solo}/versions/1").json()["detail"]


def test_numbers_are_not_reused_and_reprocess_uses_a_kept_source(client):
    from app.pipeline.run import version_dir

    mid = _setup({1: "ready", 2: "ready", 3: "failed"}, active=2)
    assert client.delete(f"/api/maps/{mid}/versions/3").status_code == 200
    job = client.post(f"/api/maps/{mid}/reprocess").json()
    assert job["version"] == 4  # not 3 again
    assert (version_dir(mid, 4) / "source" / "room.glb").exists()  # copied from v2, the newest kept version
