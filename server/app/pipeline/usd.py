"""USD import (.usdz from AR Quick Look / MultiSet / Reality Composer, .usdc, .usda, .usd).

Every UsdGeom.Mesh is triangulated and placed by its world transform; the stage's up axis and
metersPerUnit are honoured. UVs (primvars:st, vertex or faceVarying, indexed or not) and the
UsdPreviewSurface diffuse texture are kept, and the result is written as an unlit textured GLB.
"""

from __future__ import annotations

import io
import re
import zipfile
from pathlib import Path

import numpy as np

USD_EXT = {".usdz", ".usdc", ".usda", ".usd"}


def _texture_bytes(src: Path, asset) -> bytes | None:
    """Bytes of a texture asset: inside the .usdz package, or next to a loose .usdc/.usda file."""
    resolved = getattr(asset, "resolvedPath", "") or ""
    inner = re.search(r"\[(.+)\]$", resolved)
    if inner and src.suffix.lower() == ".usdz":
        with zipfile.ZipFile(src) as zf:
            name = inner.group(1)
            return zf.read(name) if name in zf.namelist() else None
    p = Path(resolved) if resolved else src.parent / asset.path
    return p.read_bytes() if p.exists() else None


def _diffuse_texture(src: Path, prim) -> bytes | None:
    from pxr import Usd, UsdShade

    mat, _ = UsdShade.MaterialBindingAPI(prim).ComputeBoundMaterial()
    if not mat:
        return None
    for p in Usd.PrimRange(mat.GetPrim()):
        sh = UsdShade.Shader(p)
        if sh and sh.GetIdAttr().Get() == "UsdUVTexture":
            f = sh.GetInput("file")
            if f and f.Get() is not None:
                return _texture_bytes(src, f.Get())
    return None


def _uvs(prim, n_points: int, indices: np.ndarray) -> np.ndarray | None:
    """Per-corner UVs (len(indices) x 2), v up (USD convention), or None."""
    from pxr import UsdGeom

    pv = UsdGeom.PrimvarsAPI(prim).GetPrimvar("st")
    if not pv or not pv.HasValue():
        return None
    st = pv.ComputeFlattened()
    if st is None:
        return None
    st = np.asarray(st, dtype=np.float64).reshape(-1, 2)
    interp = pv.GetInterpolation()
    if interp in ("vertex", "varying") and len(st) == n_points:
        return st[indices]
    if interp == "faceVarying" and len(st) == len(indices):
        return st
    return None


def load_usd(src: Path):
    """Read a USD file into a list of (vertices, faces, per-corner uv or None, texture bytes or None)
    in the stage's own axes, plus (up_axis, meters_per_unit)."""
    from pxr import Usd, UsdGeom

    stage = Usd.Stage.Open(str(src))
    if stage is None:
        raise ValueError("Could not open the USD file")
    up = "z" if UsdGeom.GetStageUpAxis(stage) == UsdGeom.Tokens.z else "y"
    mpu = float(UsdGeom.GetStageMetersPerUnit(stage) or 1.0)
    parts = []
    for prim in stage.Traverse():
        if not prim.IsA(UsdGeom.Mesh) or UsdGeom.Imageable(prim).ComputeVisibility() == UsdGeom.Tokens.invisible:
            continue
        mesh = UsdGeom.Mesh(prim)
        pts = mesh.GetPointsAttr().Get()
        counts = mesh.GetFaceVertexCountsAttr().Get()
        idx = mesh.GetFaceVertexIndicesAttr().Get()
        if not pts or not counts or not idx:
            continue
        P = np.asarray(pts, dtype=np.float64).reshape(-1, 3)
        C = np.asarray(counts, dtype=np.int64)
        I = np.asarray(idx, dtype=np.int64)
        # World transform: USD matrices are row-major with row vectors (p' = p M).
        M = np.array(UsdGeom.Xformable(prim).ComputeLocalToWorldTransform(Usd.TimeCode.Default()), dtype=np.float64)
        P = np.c_[P, np.ones(len(P))] @ M
        P = P[:, :3]
        uv_corner = _uvs(prim, len(P), I)
        # Triangulate polygons as fans over the corner list.
        starts = np.concatenate([[0], np.cumsum(C)[:-1]])
        tri_corners = [np.stack([starts[C >= k], starts[C >= k] + k - 2, starts[C >= k] + k - 1], 1)
                       for k in range(3, int(C.max()) + 1)]
        corners = np.concatenate(tri_corners) if tri_corners else np.zeros((0, 3), np.int64)
        if mesh.GetOrientationAttr().Get() == UsdGeom.Tokens.leftHanded:
            corners = corners[:, [0, 2, 1]]
        parts.append((P, I, corners, uv_corner, _diffuse_texture(src, prim)))
    if not parts:
        raise ValueError("No meshes found in the USD file")
    return parts, up, mpu


def usd_to_glb(src: Path, dst: Path, m: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Convert to an unlit textured GLB in the map frame (`m` = axis/scale matrix). Returns all
    vertices and faces for floors and navmesh."""
    import trimesh
    from PIL import Image

    from .exports import _glb_set_unlit

    parts, _, _ = load_usd(src)
    scene = trimesh.Scene()
    all_v, all_f, offset = [], [], 0
    for k, (P, I, corners, uv_corner, tex) in enumerate(parts):
        V = trimesh.transform_points(P, m)
        if uv_corner is not None:
            # Unique (vertex, uv) pairs so each glTF vertex has one UV.
            key = np.c_[I[corners.reshape(-1)], np.round(uv_corner[corners.reshape(-1)] * 1e6)]
            uniq, inverse = np.unique(key, axis=0, return_inverse=True)
            verts = V[uniq[:, 0].astype(np.int64)]
            uv = uniq[:, 1:] / 1e6  # USD st is v-up, which is also trimesh's convention (it flips to glTF on export)
            faces = inverse.reshape(-1, 3)
            visual = None
            if tex:
                img = Image.open(io.BytesIO(tex))
                img.load()
                material = trimesh.visual.material.PBRMaterial(baseColorTexture=img, metallicFactor=0.0, roughnessFactor=1.0)
                visual = trimesh.visual.TextureVisuals(uv=uv, material=material)
            tm = trimesh.Trimesh(verts, faces, visual=visual, process=False)
        else:
            faces = I[corners]
            tm = trimesh.Trimesh(V, faces, process=False)
        scene.add_geometry(tm, geom_name=f"mesh_{k}")
        all_v.append(V)
        all_f.append(I[corners] + offset)
        offset += len(V)
    scene.export(str(dst))
    _glb_set_unlit(dst)
    return np.vstack(all_v), np.vstack(all_f)
