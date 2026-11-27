"""Phone scan -> textured mesh / USDZ / PCD deliverables, from a synthetic capture of a coloured room."""

import io
import json
import math
import struct
import zipfile

import numpy as np
import pytest
import trimesh
from PIL import Image


def _room():
    """5 x 4 m room, 2.6 m high, each wall a different colour, with a box in it."""
    parts, colors = [], []
    for ext, pos, col in [((5, 0.1, 4), (2.5, -0.05, 2), (200, 190, 170)), ((5, 2.6, 0.1), (2.5, 1.3, 0), (200, 60, 60)),
                          ((5, 2.6, 0.1), (2.5, 1.3, 4), (60, 160, 60)), ((0.1, 2.6, 4), (0, 1.3, 2), (60, 80, 200)),
                          ((0.1, 2.6, 4), (5, 1.3, 2), (220, 200, 60)), ((0.8, 0.8, 0.8), (3.5, 0.4, 1.2), (120, 60, 160))]:
        b = trimesh.creation.box(extents=ext)
        b.apply_translation(pos)
        parts.append(b)
        colors += [col] * len(b.faces)
    return trimesh.util.concatenate(parts), np.array(colors, np.uint8)


def _capture(tmp_path):
    import open3d as o3d

    mesh, face_col = _room()
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(mesh.vertices.astype(np.float32)), o3d.core.Tensor(mesh.faces.astype(np.uint32)))
    W, H, f = 80, 140, 110.0
    j, i = np.mgrid[0:H, 0:W]
    rays_cam = np.stack([(i + 0.5 - W / 2) / f, (j + 0.5 - H / 2) / f, np.ones_like(i, float)], -1).reshape(-1, 3)
    frames, files = [], {}
    for k in range(48):  # turn on the spot in the middle of the room, twice round
        yaw = k * 2 * math.pi / 24
        fwd = np.array([math.sin(yaw) * 0.95, -0.3, -math.cos(yaw) * 0.95])
        fwd /= np.linalg.norm(fwd)
        right = np.cross(fwd, [0, 1, 0]); right /= np.linalg.norm(right)
        T = np.eye(4); T[:3, 0], T[:3, 1], T[:3, 2], T[:3, 3] = right, np.cross(fwd, right), fwd, [2.0, 1.4, 2.2]
        dirs = rays_cam @ T[:3, :3].T
        dirs /= np.linalg.norm(dirs, axis=1, keepdims=True)
        r = scene.cast_rays(o3d.core.Tensor(np.concatenate([np.tile(T[:3, 3], (len(dirs), 1)), dirs], 1).astype(np.float32)))
        t, pid = r["t_hit"].numpy(), r["primitive_ids"].numpy()
        z = (t / np.linalg.norm(rays_cam, axis=1)).reshape(H, W)
        z[~np.isfinite(z) | (z > 3.0)] = 0
        img = np.where(np.isfinite(t)[:, None], face_col[np.clip(pid, 0, len(face_col) - 1)], 0).reshape(H, W, 3).astype(np.uint8)
        buf = io.BytesIO()
        Image.fromarray(img).save(buf, "JPEG", quality=92)
        files[f"rgb/{k}.jpg"] = buf.getvalue()
        files[f"depth/{k}.bin"] = (z * 1000).astype("<u2").tobytes()
        frames.append({"i": k, "rgb": f"rgb/{k}.jpg", "depth": f"depth/{k}.bin", "depthWidth": W, "depthHeight": H,
                       "fx": f, "fy": f, "cx": W / 2, "cy": H / 2, "rgbWidth": W, "rgbHeight": H,
                       "pose": (T @ np.diag([1.0, -1, -1, 1])).T.reshape(-1).tolist(), "t": k * 333})
    root = tmp_path / "cap"
    root.mkdir()
    (root / "capture.json").write_text(json.dumps({"version": 2, "frames": frames}))
    for name, b in files.items():
        (root / name).parent.mkdir(exist_ok=True)
        (root / name).write_bytes(b)
    return root / "capture.json"


def test_capture_writes_textured_deliverables(tmp_path):
    from app.pipeline import sources

    out = tmp_path / "out"
    out.mkdir()
    res = sources.from_capture(_capture(tmp_path), out, lambda p, m: None)
    assert "texture_error" not in res.info, res.info.get("texture_error")
    assert res.info["texture"]["size"] == 2048
    assert len(res.faces) > 1000

    # Textured GLB: unlit material with an embedded JPEG texture, used as the display mesh.
    data = (out / "textured_mesh.glb").read_bytes()
    gltf = json.loads(data[20:20 + struct.unpack("<I", data[12:16])[0]])
    assert "KHR_materials_unlit" in gltf["extensionsUsed"]
    assert gltf["images"] and "TEXCOORD_0" in gltf["meshes"][0]["primitives"][0]["attributes"]
    assert (out / "mesh.glb").read_bytes() == data

    # The texture shows the walls' colours (red, green, blue, yellow), not grey.
    tex = np.asarray(trimesh.load(out / "textured_mesh.glb", force="mesh").visual.material.baseColorTexture.convert("RGB"))
    sat = tex.max(2).astype(int) - tex.min(2).astype(int)
    assert np.mean(sat > 80) > 0.2

    # Orientation as a glTF viewer sees it (raw TEXCOORD_0, v measured down from the top of the image):
    # the red wall (z = 0) and the green wall (z = 4) must sample their own colours.
    def accessor(i):
        a = gltf["accessors"][i]
        bv = gltf["bufferViews"][a["bufferView"]]
        start = 20 + struct.unpack("<I", data[12:16])[0] + 8 + bv.get("byteOffset", 0) + a.get("byteOffset", 0)
        width = {"SCALAR": 1, "VEC2": 2, "VEC3": 3}[a["type"]]
        dtype = {5126: "<f4", 5125: "<u4", 5123: "<u2"}[a["componentType"]]
        return np.frombuffer(data[start:start + a["count"] * width * np.dtype(dtype).itemsize], dtype).reshape(-1, width)

    attrs = gltf["meshes"][0]["primitives"][0]["attributes"]
    pos, uv = accessor(attrs["POSITION"]), accessor(attrs["TEXCOORD_0"])
    img = np.asarray(Image.open(io.BytesIO(data[20 + struct.unpack("<I", data[12:16])[0] + 8:][
        gltf["bufferViews"][gltf["images"][0]["bufferView"]].get("byteOffset", 0):][
        :gltf["bufferViews"][gltf["images"][0]["bufferView"]]["byteLength"]])).convert("RGB")).astype(int)
    for wall_z, channel in ((0.0, 0), (4.0, 1)):  # red wall, green wall
        on = (np.abs(pos[:, 2] - wall_z) < 0.1) & (pos[:, 1] > 0.4) & (pos[:, 1] < 2.2) & (pos[:, 0] > 0.5) & (pos[:, 0] < 4.5)
        assert on.sum() > 20
        px = img[np.clip((uv[on, 1] * img.shape[0]).astype(int), 0, img.shape[0] - 1),
                 np.clip((uv[on, 0] * img.shape[1]).astype(int), 0, img.shape[1] - 1)]
        col = np.median(px, axis=0)
        others = [c for c in range(3) if c != channel]
        assert col[channel] > col[others].max() + 40, f"wall at z={wall_z} samples {col} (texture upside down?)"

    # PCD header and point count.
    head = (out / "pointcloud.pcd").read_bytes()[:400].decode(errors="ignore")
    assert "FIELDS x y z rgb" in head and "DATA binary" in head

    # USDZ (when the USD library is installed) packs the texture with the mesh.
    if res.info.get("usdz"):
        names = zipfile.ZipFile(out / "textured_mesh.usdz").namelist()
        assert names[0].endswith(".usdc") and "texture.jpg" in names
    else:
        pytest.importorskip("pxr")
