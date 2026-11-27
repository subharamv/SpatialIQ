"""Ads API: create, media upload and serving, link checks, YouTube links, counters, moving with the map."""

import io

import pytest
from PIL import Image


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    # One data folder for the module: the database engine is bound when app.db is first imported,
    # so a folder per test would split files and rows across folders.
    mp = pytest.MonkeyPatch()
    mp.setenv("CLOVEAR_DATA_DIR", str(tmp_path_factory.mktemp("ads") / "data"))
    import importlib

    from app import config

    importlib.reload(config)
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as c:
        yield c
    mp.undo()


def _png(w=320, h=180) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (w, h), (219, 39, 119)).save(buf, "PNG")
    return buf.getvalue()


def _map(c) -> str:
    r = c.post("/api/maps", data={"name": "Mall", "source_type": "mesh"},
               files={"file": ("room.glb", b"not processed in this test", "model/gltf-binary")})
    assert r.status_code == 200, r.text
    return r.json()["map"]["id"]


AD = {"title": "Summer sale", "kind": "image", "link_url": "https://example.com/sale", "width_m": 1.6, "height_m": 0.9,
      "x": 1.0, "y": 1.5, "z": -2.0}


def test_image_ad_lifecycle(client):
    c = client
    map_id = _map(c)
    ad = c.post(f"/api/maps/{map_id}/ads", json=AD).json()
    assert ad["media_url"] is None and ad["views"] == 0 and ad["active"] is True

    assert c.post(f"/api/ads/{ad['id']}/media", files={"file": ("clip.mp4", b"x", "video/mp4")}).status_code == 400
    up = c.post(f"/api/ads/{ad['id']}/media", files={"file": ("banner.png", _png(), "image/png")})
    assert up.status_code == 200, up.text
    url = up.json()["media_url"]
    got = c.get(url)
    assert got.status_code == 200 and got.headers["content-type"] == "image/png" and got.content == _png()

    # A new upload gets a new URL and the old file is removed.
    url2 = c.post(f"/api/ads/{ad['id']}/media", files={"file": ("b.png", _png(64, 64), "image/png")}).json()["media_url"]
    assert url2 != url
    from app import config

    assert len(list((config.ADS_DIR / map_id).glob(f"{ad['id']}-*"))) == 1

    assert c.post(f"/api/ads/{ad['id']}/events", json={"type": "view"}).json() == {"views": 1, "clicks": 0}
    assert c.post(f"/api/ads/{ad['id']}/events", json={"type": "click"}).json() == {"views": 1, "clicks": 1}
    assert c.post(f"/api/ads/{ad['id']}/events", json={"type": "hover"}).status_code == 400

    assert c.patch(f"/api/ads/{ad['id']}", json={"link_url": "javascript:alert(1)"}).status_code == 400
    assert c.patch(f"/api/ads/{ad['id']}", json={"width_m": 50}).status_code == 400
    patched = c.patch(f"/api/ads/{ad['id']}", json={"active": False, "cta": "Shop now"}).json()
    assert patched["active"] is False and patched["cta"] == "Shop now"
    assert ad["id"] in [a["id"] for a in c.get(f"/api/maps/{map_id}/ads").json()]
    assert next(m for m in c.get("/api/maps").json() if m["id"] == map_id)["ad_count"] >= 1
    assert c.get("/api/ads/nope/media").status_code == 404

    assert c.delete(f"/api/ads/{ad['id']}").status_code == 200
    assert c.get(url2).status_code == 404
    assert not list((config.ADS_DIR / map_id).glob(f"{ad['id']}-*"))


@pytest.mark.parametrize("link", [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ?t=10",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
    "https://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ",
    "dQw4w9WgXcQ",
])
def test_youtube_links(client, link):
    map_id = _map(client)
    r = client.post(f"/api/maps/{map_id}/ads", json={**AD, "kind": "youtube", "youtube_url": link})
    assert r.status_code == 200, r.text
    assert r.json()["youtube_id"] == "dQw4w9WgXcQ"


def test_bad_input(client):
    map_id = _map(client)
    assert client.post(f"/api/maps/{map_id}/ads", json={**AD, "kind": "youtube", "youtube_url": "https://vimeo.com/1"}).status_code == 400
    assert client.post(f"/api/maps/{map_id}/ads", json={**AD, "kind": "banner"}).status_code == 400
    assert client.post(f"/api/maps/{map_id}/ads", json={**AD, "title": " "}).status_code == 400
    yt = client.post(f"/api/maps/{map_id}/ads", json={**AD, "kind": "youtube", "youtube_url": "dQw4w9WgXcQ"}).json()
    assert client.post(f"/api/ads/{yt['id']}/media", files={"file": ("a.png", _png(), "image/png")}).status_code == 400


def test_ads_move_with_the_map(client):
    map_id = _map(client)
    ad = client.post(f"/api/maps/{map_id}/ads", json=AD).json()
    r = client.post(f"/api/maps/{map_id}/placement", json={"tx": 0, "ty": 2, "tz": 0, "yaw": 90, "pitch": 0, "roll": 0})
    assert r.status_code == 200, r.text
    # Identical uploads return the same map, so other tests' ads may be on it too.
    moved = next(a for a in client.get(f"/api/maps/{map_id}/ads").json() if a["id"] == ad["id"])
    # yaw 90° about +Y: (x, z) = (1, -2) -> (-2, -1); +2 m up. The panel turns with the map.
    assert moved["x"] == pytest.approx(-2.0) and moved["y"] == pytest.approx(3.5) and moved["z"] == pytest.approx(-1.0)
    assert abs(moved["qy"]) == pytest.approx(2 ** -0.5)
