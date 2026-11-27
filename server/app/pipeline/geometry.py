"""Geometry helpers: axis conventions, floor levels, floor plans, navmesh input.

Map frame: metres, right-handed, +Y up (same as glTF, three.js, WebXR).
"""

from __future__ import annotations

import math
import os
from contextlib import contextmanager
import struct
from pathlib import Path

import numpy as np
import trimesh
from PIL import Image, ImageDraw

# Rotations into +Y up.
AXIS_MATRICES = {
    "y": np.eye(3),
    # Right-handed Z-up (E57, most scanners): rotate -90 deg about X.
    "z": np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]], dtype=float),
    # MultiSet PCD export: "swap Y and Z" (a mirror, as documented by MultiSet).
    "z_swap": np.array([[1, 0, 0], [0, 0, 1], [0, 1, 0]], dtype=float),
}


def canonical_matrix(up_axis: str, scale: float) -> np.ndarray:
    m = np.eye(4)
    m[:3, :3] = AXIS_MATRICES[up_axis] * scale
    return m


PLACEMENT_KEYS = ("tx", "ty", "tz", "yaw", "pitch", "roll")


def placement_matrix(p: dict | None) -> np.ndarray:
    """4x4 for a user placement: rotate R = Ry(yaw) Rx(pitch) Rz(roll) (degrees), then translate (tx, ty, tz).
    Same order as three.js Euler 'YXZ' (web/src/placement.ts)."""
    p = p or {}
    y, x, z = (np.radians(float(p.get(k, 0))) for k in ("yaw", "pitch", "roll"))
    ry = np.array([[np.cos(y), 0, np.sin(y)], [0, 1, 0], [-np.sin(y), 0, np.cos(y)]])
    rx = np.array([[1, 0, 0], [0, np.cos(x), -np.sin(x)], [0, np.sin(x), np.cos(x)]])
    rz = np.array([[np.cos(z), -np.sin(z), 0], [np.sin(z), np.cos(z), 0], [0, 0, 1]])
    m = np.eye(4)
    m[:3, :3] = ry @ rx @ rz
    m[:3, 3] = [float(p.get("tx", 0)), float(p.get("ty", 0)), float(p.get("tz", 0))]
    return m


def is_identity_placement(p: dict | None) -> bool:
    return all(abs(float((p or {}).get(k, 0))) < 1e-9 for k in PLACEMENT_KEYS)


# ---------------------------------------------------------------- GLB editing without decoding
# trimesh cannot decode Draco and re-encodes textures, so re-exporting a scanner GLB through it can
# silently produce a mesh whose vertices are all zero. These helpers only edit the glTF JSON (node
# transforms, index offsets) and copy the binary chunk as is.

_GLB_JSON, _GLB_BIN = 0x4E4F534A, 0x004E4942


def read_glb(path: Path) -> tuple[dict, bytes]:
    import json as _json

    data = path.read_bytes()
    if data[:4] != b"glTF":
        raise ValueError(f"{path.name} is not a binary glTF (GLB) file")
    json_len = struct.unpack("<I", data[12:16])[0]
    gltf = _json.loads(data[20:20 + json_len])
    rest = data[20 + json_len:]
    blob = b""
    if len(rest) >= 8:
        blen, btype = struct.unpack("<II", rest[:8])
        if btype == _GLB_BIN:
            blob = rest[8:8 + blen]
    if any("uri" in b for b in gltf.get("buffers", [])):
        raise ValueError(f"{path.name} references external buffers; only self-contained GLB files can be edited")
    return gltf, blob


def write_glb(gltf: dict, blob: bytes, path: Path) -> None:
    import json as _json

    blob = bytes(blob) + b"\0" * (-len(blob) % 4)
    if blob:
        gltf["buffers"] = [{"byteLength": len(blob)}]
    else:
        gltf.pop("buffers", None)
    js = _json.dumps(gltf, separators=(",", ":")).encode()
    js += b" " * (-len(js) % 4)
    total = 12 + 8 + len(js) + (8 + len(blob) if blob else 0)
    with open(path, "wb") as fh:
        fh.write(struct.pack("<4sII", b"glTF", 2, total))
        fh.write(struct.pack("<II", len(js), _GLB_JSON) + js)
        if blob:
            fh.write(struct.pack("<II", len(blob), _GLB_BIN) + blob)


def _rename_world_nodes(nodes: list[dict], suffix: str = "") -> None:
    """trimesh treats a node named "world" as its scene root and then ignores parent transforms above it."""
    for n in nodes:
        if n.get("name") == "world":
            n["name"] = f"root{suffix}"


def _gltf_matrix(m: np.ndarray) -> list[float]:
    return [float(v) for v in np.asarray(m, dtype=float).T.reshape(-1)]  # column-major


def transform_glb(src: Path, dst: Path, m: np.ndarray) -> None:
    """Apply a 4x4 transform to a GLB by parenting its scene under one node (geometry untouched)."""
    gltf, blob = read_glb(src)
    scene = gltf["scenes"][gltf.get("scene", 0)]
    _rename_world_nodes(gltf.get("nodes", []))
    gltf.setdefault("nodes", []).append({"name": "placement", "matrix": _gltf_matrix(m), "children": list(scene.get("nodes", []))})
    scene["nodes"] = [len(gltf["nodes"]) - 1]
    write_glb(gltf, blob, dst)


def _remap_texture_refs(o, offset: int) -> None:
    """Shift every textureInfo index (baseColorTexture, normalTexture, extension textures...)."""
    if isinstance(o, dict):
        for k, v in o.items():
            if k.endswith("Texture") and isinstance(v, dict) and isinstance(v.get("index"), int):
                v["index"] += offset
            _remap_texture_refs(v, offset)
    elif isinstance(o, list):
        for v in o:
            _remap_texture_refs(v, offset)


def merge_glbs(parts: list[tuple[Path, np.ndarray]], dst: Path) -> None:
    """Combine several GLBs into one, each placed by its 4x4 transform. Draco-compressed primitives and
    embedded textures are copied byte for byte. Animations, skins and cameras are dropped."""
    import copy

    keys = ("nodes", "meshes", "accessors", "bufferViews", "materials", "textures", "images", "samplers")
    out: dict = {"asset": {"version": "2.0", "generator": "SpatialIQ merge"}, "scene": 0, "scenes": [{"nodes": []}], **{k: [] for k in keys}}
    used: set[str] = set()
    required: set[str] = set()
    blob = bytearray()
    for i, (path, m) in enumerate(parts):
        g, b = read_glb(path)
        g = copy.deepcopy(g)
        blob += b"\0" * (-len(blob) % 8)
        base = len(blob)
        blob += b
        off = {k: len(out[k]) for k in keys}

        for bv in g.get("bufferViews", []):
            bv["buffer"] = 0
            bv["byteOffset"] = bv.get("byteOffset", 0) + base
            out["bufferViews"].append(bv)
        for a in g.get("accessors", []):
            if "bufferView" in a:
                a["bufferView"] += off["bufferViews"]
            sparse = a.get("sparse")
            if sparse:
                sparse["indices"]["bufferView"] += off["bufferViews"]
                sparse["values"]["bufferView"] += off["bufferViews"]
            out["accessors"].append(a)
        for img in g.get("images", []):
            if "bufferView" in img:
                img["bufferView"] += off["bufferViews"]
            out["images"].append(img)
        out["samplers"].extend(g.get("samplers", []))
        for t in g.get("textures", []):
            if "source" in t:
                t["source"] += off["images"]
            if "sampler" in t:
                t["sampler"] += off["samplers"]
            for ext in t.get("extensions", {}).values():  # KHR_texture_basisu, EXT_texture_webp, ...
                if isinstance(ext, dict) and "source" in ext:
                    ext["source"] += off["images"]
            out["textures"].append(t)
        for mat in g.get("materials", []):
            _remap_texture_refs(mat, off["textures"])
            out["materials"].append(mat)
        for mesh in g.get("meshes", []):
            for prim in mesh.get("primitives", []):
                prim["attributes"] = {k: v + off["accessors"] for k, v in prim.get("attributes", {}).items()}
                if "indices" in prim:
                    prim["indices"] += off["accessors"]
                if "material" in prim:
                    prim["material"] += off["materials"]
                if "targets" in prim:
                    prim["targets"] = [{k: v + off["accessors"] for k, v in t.items()} for t in prim["targets"]]
                draco = prim.get("extensions", {}).get("KHR_draco_mesh_compression")
                if draco:
                    draco["bufferView"] += off["bufferViews"]
                prim.get("extensions", {}).pop("KHR_materials_variants", None)
            out["meshes"].append(mesh)
        _rename_world_nodes(g.get("nodes", []), f"_{i}")
        for node in g.get("nodes", []):
            for k in ("camera", "skin", "weights", "extensions"):
                node.pop(k, None)
            if "mesh" in node:
                node["mesh"] += off["meshes"]
            if "children" in node:
                node["children"] = [c + off["nodes"] for c in node["children"]]
            out["nodes"].append(node)

        roots = g["scenes"][g.get("scene", 0)].get("nodes", []) if g.get("scenes") else []
        out["nodes"].append({"name": f"scan_{i}", "matrix": _gltf_matrix(m), "children": [r + off["nodes"] for r in roots]})
        out["scenes"][0]["nodes"].append(len(out["nodes"]) - 1)
        used.update(g.get("extensionsUsed", []))
        required.update(g.get("extensionsRequired", []))

    used.discard("KHR_materials_variants")
    used -= {"KHR_lights_punctual"}
    required &= used
    if used:
        out["extensionsUsed"] = sorted(used)
    if required:
        out["extensionsRequired"] = sorted(required)
    for k in keys:
        if not out[k]:
            del out[k]
    write_glb(out, bytes(blob), dst)


def face_normals_areas(vertices: np.ndarray, faces: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    tri = vertices[faces]
    cross = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    norm = np.linalg.norm(cross, axis=1)
    area = norm / 2
    normals = np.divide(cross, norm[:, None], out=np.zeros_like(cross), where=norm[:, None] > 0)
    return normals, area


def detect_up_axis(vertices: np.ndarray) -> str:
    """Guess Y-up vs Z-up for formats with no axis convention (OBJ, PLY, PCD...).

    Indoor scans are wider than they are tall, so the vertical axis is the
    shorter of the Y and Z extents. (Counting surfaces facing each axis fails
    in long rooms, where wall area beats floor area.) The portal can override it.
    """
    ext = vertices.max(axis=0) - vertices.min(axis=0)
    return "y" if ext[1] <= ext[2] else "z"


def floor_levels(vertices: np.ndarray, faces: np.ndarray, min_storey: float = 2.0) -> list[dict]:
    """Find walkable floor heights from upward-facing area.

    Tables and desks also face up, so a level is kept only if it has a large
    share of the upward area and sits at least `min_storey` above the level below.
    """
    normals, area = face_normals_areas(vertices, faces)
    up = (normals[:, 1] > 0.85) & (area > 0)
    if not up.any():
        return [{"level": 0, "y": float(vertices[:, 1].min()), "area_m2": 0.0}]

    cy = vertices[faces[up]][:, :, 1].mean(axis=1)
    a = area[up]
    bins = np.floor(cy / 0.05).astype(int)
    uniq, inv = np.unique(bins, return_inverse=True)
    bin_area = np.bincount(inv, weights=a)
    bin_y = np.bincount(inv, weights=a * cy) / np.maximum(bin_area, 1e-9)

    # Merge neighbouring bins within 0.3 m into candidate levels.
    order = np.argsort(bin_y)
    candidates: list[list[float]] = []  # [y_weighted_sum, area]
    last_y = None
    for i in order:
        if last_y is not None and bin_y[i] - last_y < 0.3:
            candidates[-1][0] += bin_y[i] * bin_area[i]
            candidates[-1][1] += bin_area[i]
        else:
            candidates.append([bin_y[i] * bin_area[i], bin_area[i]])
        last_y = bin_y[i]

    levels = [(s / ar, ar) for s, ar in candidates]
    max_area = max(ar for _, ar in levels)
    kept: list[tuple[float, float]] = []
    for y, ar in levels:
        if ar < 0.25 * max_area:
            continue
        if kept and y - kept[-1][0] < min_storey:
            # Too close to the level below: keep whichever is larger.
            if ar > kept[-1][1]:
                kept[-1] = (y, ar)
            continue
        kept.append((y, ar))

    return [{"level": i, "y": round(float(y), 3), "area_m2": round(float(ar), 2)} for i, (y, ar) in enumerate(kept)]


def _slice_segments(tri: np.ndarray, h: float) -> np.ndarray:
    """Intersect triangles with the plane y = h. Returns (n, 2, 2) XZ segments."""
    d = tri[:, :, 1] - h
    crossings, ends = [], []
    for a, b in ((0, 1), (1, 2), (2, 0)):
        da, db = d[:, a], d[:, b]
        c = (da * db) < 0
        t = np.divide(da, da - db, out=np.zeros_like(da), where=c)
        p = tri[:, a] + (tri[:, b] - tri[:, a]) * t[:, None]
        crossings.append(c)
        ends.append(p[:, [0, 2]])
    c = np.stack(crossings, axis=1)  # (n, 3) which edges cross the plane
    p = np.stack(ends, axis=1)  # (n, 3, 2) crossing point per edge
    two = c.sum(axis=1) == 2
    c, p = c[two], p[two]
    # The two crossing edges of each triangle, in edge order.
    idx = np.argsort(~c, axis=1, kind="stable")[:, :2]
    return np.take_along_axis(p, idx[:, :, None], axis=1)


def render_floorplan(
    vertices: np.ndarray,
    faces: np.ndarray,
    level_y: float,
    out_png: Path,
    resolution: float = 0.05,
    max_px: int = 4096,
) -> dict:
    """Top-down plan of one level: floor in light grey, walls cut at 1.0 m in dark grey.

    Pixel (px, py) maps to map coordinates x = minX + px * res, z = minZ + py * res.
    """
    tri = vertices[faces]
    normals, area = face_normals_areas(vertices, faces)
    cy = tri[:, :, 1].mean(axis=1)

    band = (cy > level_y - 0.2) & (cy < level_y + 2.5)
    if not band.any():
        band = np.ones(len(tri), dtype=bool)
    xz = tri[band][:, :, [0, 2]].reshape(-1, 2)
    min_xz = xz.min(axis=0) - 0.5
    max_xz = xz.max(axis=0) + 0.5
    extent = max_xz - min_xz
    res = max(resolution, float(extent.max()) / max_px)
    w, h = (np.ceil(extent / res).astype(int) + 1).tolist()

    img = Image.new("RGB", (w, h), (255, 255, 255))
    draw = ImageDraw.Draw(img)

    def px(p: np.ndarray) -> list[tuple[float, float]]:
        q = (p - min_xz) / res
        return [(float(x), float(y)) for x, y in q]

    floor_tri = tri[(normals[:, 1] > 0.85) & (np.abs(cy - level_y) < 0.2)]
    for t in floor_tri:
        draw.polygon(px(t[:, [0, 2]]), fill=(226, 230, 236))

    wall_band = tri[(tri[:, :, 1].min(axis=1) < level_y + 1.0) & (tri[:, :, 1].max(axis=1) > level_y + 1.0)]
    width = max(2, int(round(0.06 / res)))
    for seg in _slice_segments(wall_band, level_y + 1.0):
        draw.line(px(seg), fill=(55, 65, 81), width=width)

    img.save(out_png)
    return {
        "y": level_y,
        "min_x": float(min_xz[0]),
        "min_z": float(min_xz[1]),
        "resolution": res,
        "width": w,
        "height": h,
        "file": out_png.name,
    }


def write_nav_geometry(vertices: np.ndarray, faces: np.ndarray, path: Path) -> None:
    v = np.ascontiguousarray(vertices, dtype="<f4")
    f = np.ascontiguousarray(faces, dtype="<u4")
    with open(path, "wb") as fh:
        fh.write(struct.pack("<II", len(v), f.size))
        fh.write(v.tobytes())
        fh.write(f.tobytes())


def _node_matrix(node: dict) -> np.ndarray:
    if "matrix" in node:
        return np.array(node["matrix"], dtype=float).reshape(4, 4).T  # glTF is column-major
    m = np.eye(4)
    if "scale" in node:
        m = np.diag([*node["scale"], 1.0]) @ m
    if "rotation" in node:
        x, y, z, w = node["rotation"]
        m = trimesh.transformations.quaternion_matrix([w, x, y, z]) @ m
    if "translation" in node:
        m[:3, 3] += node["translation"]
    return m


def _load_draco_glb(path: Path) -> trimesh.Trimesh | None:
    """trimesh cannot decode KHR_draco_mesh_compression (MultiSet, Polycam and gltfpack exports use it):
    it returns faces that point at no vertices. Decode every Draco primitive with DracoPy instead,
    placed by its node's world transform. Returns None for files without Draco."""
    if path.suffix.lower() != ".glb":
        return None
    data = path.read_bytes()
    if data[:4] != b"glTF":
        return None
    json_len = struct.unpack("<I", data[12:16])[0]
    import json as _json

    gltf = _json.loads(data[20:20 + json_len])
    if "KHR_draco_mesh_compression" not in gltf.get("extensionsUsed", []):
        return None
    import DracoPy

    bin_start = 20 + json_len + 8  # BIN chunk header (length, type) follows the JSON chunk
    views = gltf["bufferViews"]
    parts: list[trimesh.Trimesh] = []

    def visit(idx: int, parent: np.ndarray) -> None:
        node = gltf["nodes"][idx]
        world = parent @ _node_matrix(node)
        if "mesh" in node:
            for prim in gltf["meshes"][node["mesh"]]["primitives"]:
                ext = prim.get("extensions", {}).get("KHR_draco_mesh_compression")
                if not ext or prim.get("mode", 4) != 4:
                    continue
                v = views[ext["bufferView"]]
                start = bin_start + v.get("byteOffset", 0)
                dm = DracoPy.decode(data[start:start + v["byteLength"]])
                pts = np.asarray(dm.points, dtype=float).reshape(-1, 3)
                faces = np.asarray(dm.faces, dtype=np.int64).reshape(-1, 3)
                parts.append(trimesh.Trimesh(trimesh.transform_points(pts, world), faces, process=False))
        for child in node.get("children", []):
            visit(child, world)

    scene = gltf["scenes"][gltf.get("scene", 0)]
    for root in scene["nodes"]:
        visit(root, np.eye(4))
    return trimesh.util.concatenate(parts) if parts else None


def glb_compression(path: Path) -> str:
    """Geometry compression of a GLB: "draco", "meshopt" or "none" (also "none" for non-GLB files)."""
    if path.suffix.lower() != ".glb":
        return "none"
    try:
        used = read_glb(path)[0].get("extensionsUsed", [])
    except Exception:
        return "none"
    if "EXT_meshopt_compression" in used or "KHR_meshopt_compression" in used:
        return "meshopt"
    return "draco" if "KHR_draco_mesh_compression" in used else "none"


def convert_glb(src: Path, dst: Path, mode: str) -> dict:
    """Re-encode a GLB with draco | meshopt | none geometry compression (tools/gltf, glTF-Transform)."""
    import json as _json
    import subprocess

    from .. import config

    proc = subprocess.run([config.NODE_BIN, str(config.GLTF_TOOL), str(src), str(dst), mode],
                          capture_output=True, text=True, timeout=600)
    last = (proc.stdout.strip().splitlines() or [""])[-1]
    if proc.returncode != 0 or not last.startswith("{"):
        raise RuntimeError(f"Mesh compression ({mode}) failed: {(proc.stderr or last).strip()[-400:]}")
    return _json.loads(last)


def compress_glb(path: Path, mode: str) -> dict:
    """Compress a display mesh in place (no-op when it already uses `mode`)."""
    before = path.stat().st_size
    if glb_compression(path) == mode:
        return {"mode": mode, "bytes": before, "unchanged": True}
    tmp = path.with_name(path.stem + ".encoding.glb")
    info = convert_glb(path, tmp, mode)
    tmp.replace(path)
    return {"mode": mode, "bytes": info["bytes"], "before_bytes": before}


@contextmanager
def plain_glb(path: Path):
    """Yield a path to an uncompressed-or-Draco version of `path` for Python readers (trimesh and the
    raw accessor readers here cannot decode Meshopt). Temporary files are removed afterwards."""
    if glb_compression(path) != "meshopt":
        yield path
        return
    tmp = path.with_name(path.stem + f".plain-{os.getpid()}.glb")
    try:
        convert_glb(path, tmp, "none")
        yield tmp
    finally:
        tmp.unlink(missing_ok=True)


def load_trimesh(path: Path) -> trimesh.Trimesh:
    """Load any mesh or scene and flatten it into one mesh in world coordinates."""
    if glb_compression(path) == "meshopt":
        with plain_glb(path) as plain:
            return load_trimesh(plain)
    draco = _load_draco_glb(path)
    if draco is not None and len(draco.faces):
        return draco
    loaded = trimesh.load(str(path), force="scene", process=False)
    if isinstance(loaded, trimesh.Scene):
        if hasattr(loaded, "to_geometry"):
            mesh = loaded.to_geometry()
        else:
            mesh = loaded.dump(concatenate=True)
    else:
        mesh = loaded
    if not isinstance(mesh, trimesh.Trimesh) or len(mesh.faces) == 0:
        raise ValueError("No triangles found in the uploaded file")
    return mesh


def decimate_for_navigation(vertices: np.ndarray, faces: np.ndarray, target: int = 600_000) -> tuple[np.ndarray, np.ndarray]:
    if len(faces) <= target:
        return vertices, faces
    import open3d as o3d

    m = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(vertices), o3d.utility.Vector3iVector(faces))
    m = m.simplify_quadric_decimation(target)
    return np.asarray(m.vertices), np.asarray(m.triangles)


def bounds(vertices: np.ndarray) -> dict:
    lo, hi = vertices.min(axis=0), vertices.max(axis=0)
    size = hi - lo
    return {
        "min": [round(float(v), 3) for v in lo],
        "max": [round(float(v), 3) for v in hi],
        "footprint_m2": round(float(size[0] * size[2]), 1),
        "height_m": round(float(size[1]), 2),
    }


def deg(rad: float) -> float:
    return rad * 180 / math.pi


# ---------------------------------------------------------------- model edits (chop, erase, floaters)
# Stored on the map in the map frame and applied while processing, after placement, so the uploaded
# source is never changed and every edit can be undone by removing it and reprocessing.
#   {"op": "box", "mode": "keep" | "remove", "min": [x, y, z], "max": [x, y, z], "matrix": row-major 4x4 map-from-box (optional)}
#   {"op": "erase", "radius": m, "points": [[x, y, z], ...]}      brush strokes over noise
#   {"op": "floaters", "min_area": m2}                               loose fragments smaller than this

_COMP = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
_NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def _read_accessor(g: dict, blob: bytes, idx: int) -> tuple[np.ndarray, bool]:
    a = g["accessors"][idx]
    dt = np.dtype(_COMP[a["componentType"]])
    n = _NCOMP[a["type"]]
    count = a["count"]
    if "bufferView" not in a:
        return np.zeros((count, n), dt), bool(a.get("normalized"))
    bv = g["bufferViews"][a["bufferView"]]
    off = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
    stride = bv.get("byteStride") or dt.itemsize * n
    arr = np.ndarray((count, n), dtype=dt, buffer=blob, offset=off, strides=(stride, dt.itemsize)).copy()
    return arr, bool(a.get("normalized"))


def _world_matrices(g: dict) -> dict[int, np.ndarray]:
    """World transform of each mesh (first node that uses it)."""
    out: dict[int, np.ndarray] = {}

    def visit(idx: int, parent: np.ndarray) -> None:
        node = g["nodes"][idx]
        world = parent @ _node_matrix(node)
        if "mesh" in node:
            out.setdefault(node["mesh"], world)
        for c in node.get("children", []):
            visit(c, world)

    for root in g["scenes"][g.get("scene", 0)].get("nodes", []):
        visit(root, np.eye(4))
    return out


def _primitive_arrays(g: dict, blob: bytes, prim: dict) -> dict[str, tuple[np.ndarray, bool]] | None:
    """Vertex attributes plus "_faces" of one triangle primitive (Draco or plain)."""
    if prim.get("mode", 4) != 4:
        return None
    draco = prim.get("extensions", {}).get("KHR_draco_mesh_compression")
    if draco:
        import DracoPy

        bv = g["bufferViews"][draco["bufferView"]]
        start = bv.get("byteOffset", 0)
        dm = DracoPy.decode(blob[start:start + bv["byteLength"]])
        pts = np.asarray(dm.points, dtype=np.float32).reshape(-1, 3)
        out = {"POSITION": (pts, False), "_faces": (np.asarray(dm.faces, dtype=np.int64).reshape(-1, 3), False)}
        # Only attributes stored per point can be kept (DracoPy indexes normals separately): normals are recomputed.
        uv = None if dm.tex_coord is None else np.asarray(dm.tex_coord, dtype=np.float32)
        if uv is not None and len(uv) == len(pts) and "TEXCOORD_0" in prim["attributes"]:
            out["TEXCOORD_0"] = (uv.reshape(len(pts), -1)[:, :2], False)
        col = None if dm.colors is None else np.asarray(dm.colors)
        if col is not None and len(col) == len(pts) and "COLOR_0" in prim["attributes"]:
            out["COLOR_0"] = (col.astype(np.uint8).reshape(len(pts), -1), True)
        return out
    out = {}
    for name in ("POSITION", "NORMAL", "TEXCOORD_0", "TEXCOORD_1", "COLOR_0"):
        if name in prim["attributes"]:
            out[name] = _read_accessor(g, blob, prim["attributes"][name])
    if "POSITION" not in out:
        return None
    if "indices" in prim:
        faces = _read_accessor(g, blob, prim["indices"])[0].astype(np.int64).reshape(-1, 3)
    else:
        faces = np.arange(len(out["POSITION"][0]), dtype=np.int64).reshape(-1, 3)
    out["_faces"] = (faces, False)
    return out


def mesh_edit_mask(tris: np.ndarray, edits: list[dict]) -> np.ndarray:
    """Which triangles (N, 3, 3 in the map frame) survive the edits."""
    keep = np.ones(len(tris), dtype=bool)
    cen = tris.mean(axis=1)
    for e in edits:
        op = e.get("op")
        if op == "box":
            m = np.array(e.get("matrix") or np.eye(4).reshape(-1), dtype=float).reshape(4, 4)
            local = trimesh.transform_points(cen, np.linalg.inv(m))
            inside = np.all((local >= np.asarray(e["min"])) & (local <= np.asarray(e["max"])), axis=1)
            keep &= inside if e.get("mode", "keep") == "keep" else ~inside
        elif op == "erase" and e.get("points"):
            from scipy.spatial import cKDTree

            r = float(e.get("radius", 0.2))
            d, _ = cKDTree(np.asarray(e["points"], dtype=float)).query(cen, distance_upper_bound=r)
            keep &= ~(d <= r)
        elif op == "floaters":
            keep &= ~_small_fragments(tris, keep, float(e.get("min_area", 0.5)))
    return keep


def _small_fragments(tris: np.ndarray, keep: np.ndarray, min_area: float) -> np.ndarray:
    """Triangles in connected pieces (sharing vertices, 1 mm tolerance) whose total area is below min_area."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    idx = np.flatnonzero(keep)
    out = np.zeros(len(tris), dtype=bool)
    if not len(idx):
        return out
    t = tris[idx]
    _, inv = np.unique(np.round(t.reshape(-1, 3), 3), axis=0, return_inverse=True)
    f = inv.reshape(-1, 3)
    n = int(f.max()) + 1
    rows = np.concatenate([f[:, 0], f[:, 1]])
    cols = np.concatenate([f[:, 1], f[:, 2]])
    _, labels = connected_components(coo_matrix((np.ones(len(rows)), (rows, cols)), shape=(n, n)), directed=False)
    face_label = labels[f[:, 0]]
    area = np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1) / 2
    piece_area = np.bincount(face_label, weights=area)
    out[idx] = piece_area[face_label] < min_area
    return out


def edit_glb(src: Path, dst: Path, edits: list[dict]) -> dict:
    """Remove triangles from a GLB by model edits, keeping materials and textures (images copied byte for byte).
    Draco primitives are written uncompressed. Returns {"triangles_before", "triangles_removed"}."""
    g, blob = read_glb(src)
    if "EXT_meshopt_compression" in g.get("extensionsUsed", []):
        raise ValueError("Model edits do not support meshopt-compressed GLB files yet; export the scan without meshopt")
    worlds = _world_matrices(g)
    prims = []  # (mesh index, primitive, arrays)
    for mi, mesh in enumerate(g.get("meshes", [])):
        for prim in mesh.get("primitives", []):
            arrays = _primitive_arrays(g, blob, prim)
            if arrays is not None and mi in worlds:
                prims.append((mi, prim, arrays))
    tris = [trimesh.transform_points(a["POSITION"][0].astype(float), worlds[mi])[a["_faces"][0]] for mi, _, a in prims]
    counts = [len(t) for t in tris]
    keep_all = mesh_edit_mask(np.concatenate(tris) if tris else np.zeros((0, 3, 3)), edits)
    if not keep_all.any():
        raise ValueError("The model edits remove the whole model. Check the chop box and eraser strokes.")

    drop = ("accessors", "bufferViews", "buffers", "animations", "skins", "extensionsUsed", "extensionsRequired")
    out = {k: v for k, v in g.items() if k not in drop}
    out["accessors"], out["bufferViews"] = [], []
    new = bytearray()

    def view(data: bytes, target: int | None = None) -> int:
        new.extend(b"\0" * (-len(new) % 4))
        bv = {"buffer": 0, "byteOffset": len(new), "byteLength": len(data)}
        if target:
            bv["target"] = target
        new.extend(data)
        out["bufferViews"].append(bv)
        return len(out["bufferViews"]) - 1

    def accessor(arr: np.ndarray, normalized: bool = False, target: int | None = None, bounds: bool = False) -> int:
        arr = np.ascontiguousarray(arr)
        ctype = {v: k for k, v in _COMP.items()}[arr.dtype.type]
        a = {"bufferView": view(arr.tobytes(), target), "componentType": ctype, "count": len(arr),
             "type": {1: "SCALAR", 2: "VEC2", 3: "VEC3", 4: "VEC4"}[arr.shape[1] if arr.ndim > 1 else 1]}
        if normalized:
            a["normalized"] = True
        if bounds:
            a["min"], a["max"] = arr.min(axis=0).tolist(), arr.max(axis=0).tolist()
        out["accessors"].append(a)
        return len(out["accessors"]) - 1

    for img in out.get("images", []):
        if "bufferView" in img:
            src_bv = g["bufferViews"][img["bufferView"]]
            start = src_bv.get("byteOffset", 0)
            img["bufferView"] = view(blob[start:start + src_bv["byteLength"]])

    out["meshes"] = [{**{k: v for k, v in m.items() if k != "primitives"}, "primitives": []} for m in g.get("meshes", [])]
    pos = 0
    for (mi, prim, arrays), n in zip(prims, counts):
        keep = keep_all[pos:pos + n]
        pos += n
        faces = arrays["_faces"][0][keep]
        if not len(faces):
            continue
        used, remap = np.unique(faces, return_inverse=True)
        faces = remap.reshape(-1, 3)
        attrs = {}
        for name, (arr, norm) in arrays.items():
            if name == "_faces":
                continue
            data = arr[used].astype(np.float32) if arr.dtype.kind == "f" else arr[used]
            attrs[name] = accessor(data, norm, 34962, bounds=name == "POSITION")
        idx = faces.astype(np.uint16 if len(used) < 65536 else np.uint32).reshape(-1)
        p = {"attributes": attrs, "indices": accessor(idx, target=34963), "mode": 4}
        if "material" in prim:
            p["material"] = prim["material"]
        out["meshes"][mi]["primitives"].append(p)
    # Meshes left without triangles: detach them from their nodes.
    empty = {i for i, m in enumerate(out["meshes"]) if not m["primitives"]}
    for node in out.get("nodes", []):
        if node.get("mesh") in empty:
            del node["mesh"]
        for k in ("skin", "weights"):
            node.pop(k, None)
    used_ext = set(g.get("extensionsUsed", [])) - {"KHR_draco_mesh_compression", "KHR_mesh_quantization", "EXT_meshopt_compression"}
    if used_ext:
        out["extensionsUsed"] = sorted(used_ext)
    req = set(g.get("extensionsRequired", [])) & used_ext
    if req:
        out["extensionsRequired"] = sorted(req)
    write_glb(out, bytes(new), dst)
    return {"triangles_before": int(sum(counts)), "triangles_removed": int((~keep_all).sum())}
