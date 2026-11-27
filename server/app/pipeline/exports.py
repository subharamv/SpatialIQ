"""Scan deliverables in the same shape as MultiSet's: textured_mesh.glb, textured_mesh.usdz, pointcloud.pcd.

All in the map frame (metres, +Y up). The GLB uses an unlit material (KHR_materials_unlit), because the
photo texture already contains the room's lighting; the USDZ is for AR Quick Look on iPhone/iPad.
"""

from __future__ import annotations

import io
import json
import struct
from pathlib import Path

import numpy as np

from .texture import TexturedMesh


def _glb_set_unlit(path: Path) -> None:
    """Mark every material KHR_materials_unlit (trimesh cannot write the extension itself)."""
    data = path.read_bytes()
    json_len = struct.unpack("<I", data[12:16])[0]
    gltf = json.loads(data[20:20 + json_len])
    for m in gltf.get("materials", []):
        m.setdefault("extensions", {})["KHR_materials_unlit"] = {}
        m.setdefault("pbrMetallicRoughness", {}).update({"metallicFactor": 0.0, "roughnessFactor": 1.0})
    used = gltf.setdefault("extensionsUsed", [])
    if "KHR_materials_unlit" not in used:
        used.append("KHR_materials_unlit")
    js = json.dumps(gltf, separators=(",", ":")).encode()
    js += b" " * ((4 - len(js) % 4) % 4)
    rest = data[20 + json_len:]  # BIN chunk (header + payload) unchanged
    total = 12 + 8 + len(js) + len(rest)
    path.write_bytes(struct.pack("<4sII", b"glTF", 2, total) + struct.pack("<I4s", len(js), b"JSON") + js + rest)


def write_textured_glb(tm: TexturedMesh, path: Path, quality: int = 88) -> None:
    import trimesh
    from PIL import Image

    img = Image.fromarray(tm.texture)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=quality)  # JPEG keeps the GLB small, like MultiSet's
    buf.seek(0)
    tex = Image.open(buf)
    material = trimesh.visual.material.PBRMaterial(baseColorTexture=tex, metallicFactor=0.0, roughnessFactor=1.0)
    # trimesh uses v-up UVs and flips them to glTF's v-down on export: hand it v-up.
    uv_up = np.c_[tm.uv[:, 0], 1.0 - tm.uv[:, 1]]
    mesh = trimesh.Trimesh(tm.vertices, tm.faces, visual=trimesh.visual.TextureVisuals(uv=uv_up, material=material),
                           process=False)
    mesh.export(str(path))
    _glb_set_unlit(path)


def write_usdz(tm: TexturedMesh, path: Path) -> bool:
    """USDZ for AR Quick Look. Returns False when the USD library is not installed."""
    try:
        from pxr import Gf, Sdf, Usd, UsdGeom, UsdShade, UsdUtils, Vt
    except ImportError:
        return False
    from PIL import Image

    work = path.with_suffix(".usdz.d")
    work.mkdir(exist_ok=True)
    Image.fromarray(tm.texture).save(work / "texture.jpg", quality=88)
    usdc = work / "scan.usdc"
    stage = Usd.Stage.CreateNew(str(usdc))
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.y)
    UsdGeom.SetStageMetersPerUnit(stage, 1.0)
    root = UsdGeom.Xform.Define(stage, "/Scan")
    stage.SetDefaultPrim(root.GetPrim())
    mesh = UsdGeom.Mesh.Define(stage, "/Scan/Mesh")
    mesh.CreatePointsAttr(Vt.Vec3fArray.FromNumpy(tm.vertices.astype(np.float32)))
    mesh.CreateFaceVertexCountsAttr(Vt.IntArray.FromNumpy(np.full(len(tm.faces), 3, np.int32)))
    mesh.CreateFaceVertexIndicesAttr(Vt.IntArray.FromNumpy(tm.faces.reshape(-1).astype(np.int32)))
    mesh.CreateSubdivisionSchemeAttr(UsdGeom.Tokens.none)
    mesh.CreateDoubleSidedAttr(True)
    lo, hi = tm.vertices.min(0), tm.vertices.max(0)
    mesh.CreateExtentAttr([Gf.Vec3f(*map(float, lo)), Gf.Vec3f(*map(float, hi))])
    st = UsdGeom.PrimvarsAPI(mesh).CreatePrimvar("st", Sdf.ValueTypeNames.TexCoord2fArray, UsdGeom.Tokens.vertex)
    uv = tm.uv.copy()
    uv[:, 1] = 1.0 - uv[:, 1]  # USD: v up
    st.Set(Vt.Vec2fArray.FromNumpy(uv.astype(np.float32)))

    mat = UsdShade.Material.Define(stage, "/Scan/Material")
    shader = UsdShade.Shader.Define(stage, "/Scan/Material/Surface")
    shader.CreateIdAttr("UsdPreviewSurface")
    shader.CreateInput("roughness", Sdf.ValueTypeNames.Float).Set(1.0)
    shader.CreateInput("metallic", Sdf.ValueTypeNames.Float).Set(0.0)
    reader = UsdShade.Shader.Define(stage, "/Scan/Material/st")
    reader.CreateIdAttr("UsdPrimvarReader_float2")
    reader.CreateInput("varname", Sdf.ValueTypeNames.Token).Set("st")
    image = UsdShade.Shader.Define(stage, "/Scan/Material/Texture")
    image.CreateIdAttr("UsdUVTexture")
    image.CreateInput("file", Sdf.ValueTypeNames.Asset).Set("./texture.jpg")
    image.CreateInput("st", Sdf.ValueTypeNames.Float2).ConnectToSource(reader.ConnectableAPI(), "result")
    image.CreateOutput("rgb", Sdf.ValueTypeNames.Float3)
    # The photo already holds the lighting: drive emissive too, so Quick Look does not darken it.
    for name in ("diffuseColor", "emissiveColor"):
        shader.CreateInput(name, Sdf.ValueTypeNames.Color3f).ConnectToSource(image.ConnectableAPI(), "rgb")
    mat.CreateSurfaceOutput().ConnectToSource(shader.ConnectableAPI(), "surface")
    UsdShade.MaterialBindingAPI.Apply(mesh.GetPrim()).Bind(mat)
    stage.GetRootLayer().Save()
    ok = UsdUtils.CreateNewARKitUsdzPackage(Sdf.AssetPath(str(usdc)), str(path))
    for f in work.iterdir():
        f.unlink()
    work.rmdir()
    return bool(ok) and path.exists()


def write_pcd(points: np.ndarray, colors: np.ndarray | None, path: Path) -> None:
    """Binary PCD (x y z [rgb]), readable by PCL, CloudCompare and MultiSet tools."""
    pts = points.astype("<f4")
    n = len(pts)
    if colors is not None:
        c = np.clip(colors * 255 if colors.max() <= 1.0 else colors, 0, 255).astype(np.uint32)
        rgb = ((c[:, 0] << 16) | (c[:, 1] << 8) | c[:, 2]).view("<f4")
        body = np.concatenate([pts, rgb[:, None]], 1).astype("<f4")
        fields, size, typ, count = "x y z rgb", "4 4 4 4", "F F F F", "1 1 1 1"
    else:
        body, fields, size, typ, count = pts, "x y z", "4 4 4", "F F F", "1 1 1"
    header = (f"# .PCD v0.7 - Point Cloud Data file format\nVERSION 0.7\nFIELDS {fields}\nSIZE {size}\nTYPE {typ}\n"
              f"COUNT {count}\nWIDTH {n}\nHEIGHT 1\nVIEWPOINT 0 0 0 1 0 0 0\nPOINTS {n}\nDATA binary\n")
    path.write_bytes(header.encode() + np.ascontiguousarray(body).tobytes())


def apply_placement(out_dir: Path, m: np.ndarray) -> None:
    """Move the scan deliverables with the map (same 4x4 placement as mesh.glb)."""
    from .geometry import transform_glb

    glb = out_dir / "textured_mesh.glb"
    if glb.exists():
        transform_glb(glb, glb, m)
    pcd = out_dir / "pointcloud.pcd"
    if pcd.exists():
        import open3d as o3d

        cloud = o3d.io.read_point_cloud(str(pcd))
        pts = np.asarray(cloud.points) @ m[:3, :3].T + m[:3, 3]
        write_pcd(pts, np.asarray(cloud.colors) if cloud.has_colors() else None, pcd)
    usdz = out_dir / "textured_mesh.usdz"
    if usdz.exists() and glb.exists():
        import trimesh

        from .texture import TexturedMesh

        tm = trimesh.load(str(glb), force="mesh", process=False)  # ours are not Draco-compressed
        tex = np.asarray(tm.visual.material.baseColorTexture.convert("RGB"))
        uv = np.asarray(tm.visual.uv)  # trimesh gives v-up; TexturedMesh holds glTF v-down
        write_usdz(TexturedMesh(np.asarray(tm.vertices), np.asarray(tm.faces), np.c_[uv[:, 0], 1.0 - uv[:, 1]], tex), usdz)
