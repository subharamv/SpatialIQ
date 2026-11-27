"""MultiSet VPS as a localization provider (optional).

Use it while our own VPS engine is being built: upload MultiSet's map mesh
(TexturedMesh.glb / Mesh.glb, +Y up, origin unchanged) as a SpatialIQ map and set
its MultiSet map code. Poses then land in the same frame as our POIs.
"""

from __future__ import annotations

import base64
import time

import httpx

from .. import config

_token: dict = {"value": None, "expires": 0.0}


def available() -> bool:
    return bool(config.MULTISET_CLIENT_ID and config.MULTISET_CLIENT_SECRET)


def _get_token(client: httpx.Client) -> str:
    if _token["value"] and time.time() < _token["expires"] - 60:
        return _token["value"]
    basic = base64.b64encode(f"{config.MULTISET_CLIENT_ID}:{config.MULTISET_CLIENT_SECRET}".encode()).decode()
    r = client.post(f"{config.MULTISET_API}/m2m/token", headers={"Authorization": f"Basic {basic}"})
    r.raise_for_status()
    body = r.json()
    if body.get("error"):
        raise RuntimeError(f"MultiSet auth failed: {body['error']}")
    _token["value"] = body["token"]
    _token["expires"] = time.time() + 30 * 60  # documented lifetime
    return _token["value"]


def localize(image_jpeg: bytes, fx: float, fy: float, cx: float, cy: float, width: int, height: int, map_code: str) -> dict:
    with httpx.Client(timeout=20) as client:
        token = _get_token(client)
        r = client.post(
            f"{config.MULTISET_API}/vps/map/query",
            headers={"Authorization": f"Bearer {token}"},
            json={
                "queryImage": base64.b64encode(image_jpeg).decode(),
                "fx": fx,
                "fy": fy,
                "px": cx,
                "py": cy,
                "width": width,
                "height": height,
                "mapCode": map_code,
                "isRightHanded": True,  # right-handed, +Y up: the three.js / WebXR frame
            },
        )
        r.raise_for_status()
        b = r.json()
    if not b.get("poseFound"):
        return {"pose_found": False, "provider": "multiset"}
    return {
        "pose_found": True,
        "provider": "multiset",
        "position": b["position"],
        "rotation": b["rotation"],
        "confidence": b.get("confidence"),
        # MultiSet does not document the camera's forward axis for right-handed
        # output. The client applies a configurable correction; verify it with
        # the mesh overlay before trusting it.
        "camera_convention": "multiset-righthanded",
    }
