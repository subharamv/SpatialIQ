"""Convert each input type into the canonical display mesh (mesh.glb) plus
triangle arrays in the map frame (metres, +Y up) for navigation processing."""

from __future__ import annotations

import json
import shutil
import subprocess
import warnings
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import numpy as np
import trimesh

from .geometry import canonical_matrix, convert_glb, detect_up_axis, glb_compression, load_trimesh, merge_glbs, transform_glb

Progress = Callable[[float, str], None]

MESH_EXT = {".glb", ".gltf", ".obj", ".ply", ".stl", ".off", ".fbx"}
POINT_EXT = {".pcd", ".ply", ".xyz", ".xyzn", ".xyzrgb", ".pts"}
VIDEO_EXT = {".mp4", ".mov", ".insv"}


@dataclass
class SourceResult:
    vertices: np.ndarray
    faces: np.ndarray
    info: dict = field(default_factory=dict)


# Which file inside a zip to use, by the source type chosen at upload.
ZIP_PREFERENCE = {
    "e57": (".e57",),
    "pointcloud": (".pcd", ".ply", ".xyz", ".xyzrgb", ".xyzn", ".pts"),
    "video360": (".mp4", ".mov"),
    "mesh": (".glb", ".gltf", ".usdz", ".usdc", ".usda", ".obj", ".fbx", ".ply", ".stl"),
}
ZIP_FALLBACK = (".e57", ".glb", ".gltf", ".usdz", ".usdc", ".usda", ".obj", ".ply", ".pcd", ".fbx", ".stl", ".xyz", ".pts", ".mp4")


def unpack_source(upload: Path, work: Path, source_type: str | None = None, progress: Progress | None = None) -> Path:
    """If the upload is a zip (an E57 export, OBJ + MTL + textures, a phone capture),
    extract it and return the main file: the type chosen at upload first, then any supported file.
    When a zip holds several matches (e.g. one E57 per floor), the largest is used."""
    if upload.suffix.lower() != ".zip":
        return upload
    target = work / "unzipped"
    with zipfile.ZipFile(upload) as zf:
        members = [m for m in zf.infolist() if not m.is_dir()]
        for m in members:
            dest = (target / m.filename).resolve()
            if not str(dest).startswith(str(target.resolve())):
                raise ValueError(f"Unsafe path in zip: {m.filename}")
        total = sum(m.file_size for m in members) or 1
        done = 0
        last = 0.0
        for m in members:
            dest = target / m.filename
            dest.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(m) as src, open(dest, "wb") as out:
                while chunk := src.read(16 * 1024 * 1024):
                    out.write(chunk)
                    done += len(chunk)
                    if progress and done / total - last > 0.02:
                        last = done / total
                        progress(0.04 * last, f"Extracting archive: {done / 1e9:.2f} of {total / 1e9:.2f} GB")
    if (target / "capture.json").exists():
        return target / "capture.json"

    files = [p for p in target.rglob("*") if p.is_file() and "__MACOSX" not in p.parts and not p.name.startswith("._")]
    for ext in ZIP_PREFERENCE.get(source_type or "", ()) + ZIP_FALLBACK:
        found = [p for p in files if p.suffix.lower() == ext]
        if found:
            return max(found, key=lambda p: p.stat().st_size)
    names = ", ".join(sorted({p.suffix.lower() or p.name for p in files})[:12]) or "nothing"
    raise ValueError(f"The zip has no supported file (E57, GLB, glTF, OBJ, PLY, PCD, XYZ, MP4). It contains: {names}")


# ---------------------------------------------------------------- meshes


def from_mesh(src: Path, out_dir: Path, up_axis: str, scale: float, progress: Progress) -> SourceResult:
    progress(0.1, "Loading mesh")
    source_compression = glb_compression(src)
    if source_compression == "meshopt":
        # Decode once (working copy): model edits and merges read plain or Draco GLBs. The map's own
        # compression setting is applied to the display mesh at the end of processing.
        convert_glb(src, src, "none")
    mesh = load_trimesh(src)
    if up_axis != "auto":
        axis = up_axis
    elif src.suffix.lower() in (".glb", ".gltf"):
        axis = "y"  # glTF is Y-up by specification
    else:
        axis = detect_up_axis(np.asarray(mesh.vertices))
    m = canonical_matrix(axis, scale)

    progress(0.25, f"Writing display mesh (up axis: {axis})")
    out = out_dir / "mesh.glb"
    if src.suffix.lower() == ".glb" and axis == "y" and scale == 1.0:
        # Keep the original file byte for byte: textures stay intact and the
        # frame stays identical to the source (e.g. a MultiSet map mesh).
        shutil.copyfile(src, out)
    elif src.suffix.lower() == ".glb":
        # Re-orient through a parent node: a trimesh re-export loses Draco geometry.
        transform_glb(src, out, m)
    else:
        scene = trimesh.load(str(src), force="scene", process=False)
        scene.apply_transform(m)
        scene.export(str(out))

    v = trimesh.transform_points(mesh.vertices, m)
    # "auto" compression keeps an upload as it came (byte for byte when it was copied above).
    return SourceResult(np.asarray(v), np.asarray(mesh.faces), {"up_axis": axis, "scale": scale,
                                                                 "source_compression": source_compression})


def from_usd(src: Path, out_dir: Path, up_axis: str, scale: float, progress: Progress) -> SourceResult:
    """USDZ / USD (AR Quick Look, MultiSet, Reality Composer) -> textured GLB in the map frame."""
    from .usd import load_usd, usd_to_glb

    progress(0.1, "Reading USD")
    _, stage_up, mpu = load_usd(src)
    axis = stage_up if up_axis == "auto" else up_axis
    m = canonical_matrix(axis, scale * mpu)  # USD stages may be in centimetres (metersPerUnit 0.01)
    progress(0.25, f"Writing display mesh (up axis: {axis})")
    v, f = usd_to_glb(src, out_dir / "mesh.glb", m)
    return SourceResult(v, f, {"up_axis": axis, "scale": scale, "meters_per_unit": mpu, "source_format": src.suffix.lower()[1:]})


# ---------------------------------------------------------------- point clouds


def _drop_far_fragments(pcd, cell: float = 0.25, min_share: float = 0.05, near_m: float = 1.0):
    """Keep the scan's connected parts; drop small clusters of points floating away from it.

    Points are binned on a coarse grid (25 cm, coarser for very large scans) and grouped into connected
    pieces (26-neighbourhood). The largest piece stays, and so does any piece with at least `min_share` of the
    points or lying within `near_m` of the largest one's bounds (the far side of a gap or a doorway). Smaller
    pieces floating further away are reflections or tracking glitches (a SiteScape scan had 1 % of its points
    4.5 m below the floor), which otherwise become fake floor levels and stretch the map."""
    from scipy import ndimage

    pts = np.asarray(pcd.points)
    if len(pts) < 1000:
        return pcd
    lo = pts.min(0)
    span = pts.max(0) - lo
    while np.prod(np.ceil(span / cell) + 1) > 60_000_000:  # keep the grid small for building-size scans
        cell *= 1.5
    idx = np.floor((pts - lo) / cell).astype(np.int64)
    shape = tuple(int(v) for v in idx.max(0) + 1)
    grid = np.zeros(shape, bool)
    grid[idx[:, 0], idx[:, 1], idx[:, 2]] = True
    labels, n = ndimage.label(grid, structure=np.ones((3, 3, 3), bool))
    if n <= 1:
        return pcd
    lab = labels[idx[:, 0], idx[:, 1], idx[:, 2]]
    counts = np.bincount(lab, minlength=n + 1)
    main = int(np.argmax(counts[1:]) + 1)
    mp = pts[lab == main]
    mlo, mhi = mp.min(0) - near_m, mp.max(0) + near_m
    keep_labels = counts >= max(1, min_share * len(pts))
    for k in np.flatnonzero(~keep_labels):
        if k == 0 or counts[k] == 0:
            continue
        q = pts[lab == k]
        if np.all(q.max(0) >= mlo) and np.all(q.min(0) <= mhi):  # overlaps the main piece's padded box
            keep_labels[k] = True
    keep_labels[main] = True
    keep_labels[0] = False
    keep = np.flatnonzero(keep_labels[lab])
    return pcd.select_by_index(keep) if len(keep) < len(pts) else pcd


def _poisson_mesh(points: np.ndarray, colors: np.ndarray | None, normals: np.ndarray | None, progress: Progress):
    import open3d as o3d

    pcd = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(points))
    if colors is not None:
        pcd.colors = o3d.utility.Vector3dVector(np.clip(colors, 0, 1))
    if normals is not None:
        pcd.normals = o3d.utility.Vector3dVector(normals)

    # Keep the cloud under ~1M points so meshing stays within memory.
    voxel = 0.03
    pcd = pcd.voxel_down_sample(voxel)
    while len(pcd.points) > 1_000_000:
        voxel *= 1.4
        pcd = pcd.voxel_down_sample(voxel)
    pcd, _ = pcd.remove_statistical_outlier(nb_neighbors=20, std_ratio=2.0)
    pcd = _drop_far_fragments(pcd)

    progress(0.4, f"Estimating normals ({len(pcd.points):,} points)")
    if normals is None or not pcd.has_normals():
        pcd.estimate_normals(o3d.geometry.KDTreeSearchParamHybrid(radius=voxel * 4, max_nn=30))
        # Indoors, surfaces face the inside of the space: orient towards the
        # centre at mid-height. (orient_normals_consistent_tangent_plane is far
        # too slow at this size; E57 uses each scanner station instead.)
        lo, hi = pcd.get_min_bound(), pcd.get_max_bound()
        pcd.orient_normals_towards_camera_location((lo + hi) / 2)

    progress(0.5, "Poisson surface reconstruction")
    extent = float(np.max(pcd.get_max_bound() - pcd.get_min_bound()))
    depth = int(np.clip(np.ceil(np.log2(extent / voxel)), 8, 11))
    mesh, dens = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(pcd, depth=depth)
    dens = np.asarray(dens)
    mesh.remove_vertices_by_mask(dens < np.quantile(dens, 0.05))
    bbox = pcd.get_axis_aligned_bounding_box()
    bbox = bbox.scale(1.02, bbox.get_center())
    mesh = mesh.crop(bbox)
    if len(mesh.triangles) > 800_000:
        mesh = mesh.simplify_quadric_decimation(800_000)
    mesh.remove_degenerate_triangles()
    mesh.remove_unreferenced_vertices()
    return mesh


def _export_o3d_mesh(mesh, out: Path) -> SourceResult:
    v = np.asarray(mesh.vertices)
    f = np.asarray(mesh.triangles)
    colors = np.asarray(mesh.vertex_colors) if mesh.has_vertex_colors() else None
    tm = trimesh.Trimesh(
        vertices=v,
        faces=f,
        vertex_colors=(colors * 255).astype(np.uint8) if colors is not None else None,
        process=False,
    )
    tm.export(str(out))
    return SourceResult(v, f)


def _transform_cloud(points: np.ndarray, normals: np.ndarray | None, up_axis: str, scale: float):
    if up_axis == "auto":
        up_axis = detect_up_axis(points)
    m = canonical_matrix(up_axis, scale)[:3, :3]
    points = points @ m.T
    if normals is not None:
        normals = normals @ (m / scale).T
    return points, normals, up_axis


def from_pointcloud(src: Path, out_dir: Path, up_axis: str, scale: float, progress: Progress) -> SourceResult:
    import open3d as o3d

    progress(0.1, "Reading point cloud")
    pcd = o3d.io.read_point_cloud(str(src))
    if len(pcd.points) == 0:
        # A .ply may be a mesh rather than points.
        return from_mesh(src, out_dir, up_axis, scale, progress)
    points = np.asarray(pcd.points)
    colors = np.asarray(pcd.colors) if pcd.has_colors() else None
    normals = np.asarray(pcd.normals) if pcd.has_normals() else None
    points, normals, axis = _transform_cloud(points, normals, up_axis, scale)
    mesh = _poisson_mesh(points, colors, normals, progress)
    res = _export_o3d_mesh(mesh, out_dir / "mesh.glb")
    res.info = {"up_axis": axis, "scale": scale, "input_points": int(len(points))}
    return res


E57_CHUNK = 2_000_000  # points read per chunk; keeps memory flat for multi-GB files
E57_VOXEL = 0.02  # thinning while reading (2 cm), far below what navigation needs


def _voxel_keys(pts: np.ndarray, voxel: float) -> np.ndarray:
    """One int64 key per 2 cm cell (valid up to +/- 20 km from the origin)."""
    q = np.floor(pts / voxel).astype(np.int64) + (1 << 20)
    return (q[:, 0] << 42) | (q[:, 1] << 21) | q[:, 2]


def _thin(pts: np.ndarray, cols: np.ndarray | None, voxel: float):
    _, idx = np.unique(_voxel_keys(pts, voxel), return_index=True)
    return pts[idx], (cols[idx] if cols is not None else None)


def _read_e57_scan(e57, index: int, voxel: float, on_chunk: Callable[[int, int], None]):
    """Stream one scan in chunks, transform to world, thin to `voxel`.

    pye57's read_scan loads every point of a scan at once (a 1.7 GB E57 needed
    more than 6 GB of RAM); this reads E57_CHUNK points at a time instead.
    """
    from pye57 import libe57

    header = e57.get_header(index)
    fields = header.point_fields
    cartesian = "cartesianX" in fields
    xyz_fields = ["cartesianX", "cartesianY", "cartesianZ"] if cartesian else ["sphericalRange", "sphericalAzimuth", "sphericalElevation"]
    want = list(xyz_fields)
    has_color = all(c in fields for c in ("colorRed", "colorGreen", "colorBlue"))
    if has_color:
        want += ["colorRed", "colorGreen", "colorBlue"]
    invalid = "cartesianInvalidState" if cartesian else "sphericalInvalidState"
    if invalid in fields:
        want.append(invalid)

    color_max = 255.0
    if has_color:
        try:
            limits = header.node["colorLimits"]
            color_max = float(max(limits["colorRedMaximum"].value(), limits["colorGreenMaximum"].value(), limits["colorBlueMaximum"].value())) or 255.0
        except libe57.E57Exception:
            pass

    total = header.point_count
    capacity = min(E57_CHUNK, max(total, 1))
    data, buffers = e57.make_buffers(want, capacity)
    reader = header.points.reader(buffers)
    rot = header.rotation_matrix if header.has_pose() else np.eye(3)
    trans = np.asarray(header.translation, dtype=float) if header.has_pose() else np.zeros(3)

    pts_parts, col_parts = [], []
    done = 0
    try:
        while True:
            n = reader.read()
            if n <= 0:
                break
            if cartesian:
                xyz = np.stack([data[f][:n] for f in xyz_fields], axis=1).astype(np.float64)
            else:
                r, az, el = (data[f][:n].astype(np.float64) for f in xyz_fields)
                xyz = np.stack([r * np.cos(el) * np.cos(az), r * np.cos(el) * np.sin(az), r * np.sin(el)], axis=1)
            keep = np.isfinite(xyz).all(axis=1)
            if invalid in data:
                keep &= data[invalid][:n] == 0
            xyz = xyz[keep] @ rot.T + trans
            cols = None
            if has_color:
                cols = np.stack([data[c][:n] for c in ("colorRed", "colorGreen", "colorBlue")], axis=1)[keep].astype(np.float32) / color_max
            xyz, cols = _thin(xyz.astype(np.float32), cols, voxel)
            pts_parts.append(xyz)
            if cols is not None:
                col_parts.append(cols)
            done += n
            on_chunk(done, total)
    finally:
        reader.close()

    if not pts_parts:
        return np.zeros((0, 3)), None, trans
    pts = np.concatenate(pts_parts)
    cols = np.concatenate(col_parts) if col_parts else None
    pts, cols = _thin(pts, cols, voxel)  # chunks overlap in space
    return pts.astype(np.float64), (cols.astype(np.float64) if cols is not None else None), trans


def from_e57(src: Path, out_dir: Path, up_axis: str, scale: float, progress: Progress) -> SourceResult:
    import open3d as o3d
    import pye57

    e57 = pye57.E57(str(src))
    n_scans = e57.scan_count
    total_points = sum(e57.get_header(i).point_count for i in range(n_scans))
    progress(0.05, f"Reading E57: {n_scans} scan(s), {total_points / 1e6:.1f} M points")
    all_pts, all_cols, all_nrm = [], [], []
    read_before = 0
    for i in range(n_scans):
        def on_chunk(done: int, total: int, i=i, base=read_before) -> None:
            frac = (base + done) / max(total_points, 1)
            progress(0.05 + 0.3 * frac, f"Reading scan {i + 1}/{n_scans}: {(base + done) / 1e6:.1f} of {total_points / 1e6:.1f} M points")

        pts, cols, station = _read_e57_scan(e57, i, E57_VOXEL, on_chunk)
        read_before += e57.get_header(i).point_count
        if len(pts) == 0:
            continue
        # Orient normals towards this scan's station, which gives consistent
        # normals for Poisson even across many rooms.
        p = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(pts))
        if cols is not None:
            p.colors = o3d.utility.Vector3dVector(np.clip(cols, 0, 1))
        p.estimate_normals(o3d.geometry.KDTreeSearchParamHybrid(radius=0.08, max_nn=30))
        p.orient_normals_towards_camera_location(station)
        all_pts.append(np.asarray(p.points))
        all_nrm.append(np.asarray(p.normals))
        if p.has_colors():
            all_cols.append(np.asarray(p.colors))
        del p, pts, cols
    if not all_pts:
        raise ValueError("The E57 file contains no valid points")

    points = np.concatenate(all_pts)
    normals = np.concatenate(all_nrm)
    colors = np.concatenate(all_cols) if len(all_cols) == len(all_pts) else None
    if up_axis == "auto":
        up_axis = "z"  # E57 is Z-up by specification
    points, normals, axis = _transform_cloud(points, normals, up_axis, scale)
    mesh = _poisson_mesh(points, colors, normals, progress)
    res = _export_o3d_mesh(mesh, out_dir / "mesh.glb")
    res.info = {"up_axis": axis, "scale": scale, "scans": e57.scan_count, "input_points": int(len(points))}
    return res


# ---------------------------------------------------------------- mobile capture (WebXR depth)


CAPTURE_MAX_DEPTH = 3.0  # phone depth error grows with the square of range; past ~3 m it is mostly noise


def _filter_phone_depth(mm: np.ndarray, max_depth: float = CAPTURE_MAX_DEPTH) -> tuple[np.ndarray, float]:
    """Clean one ARCore depth frame (uint16 mm): 3x3 median against speckle, drop flying pixels
    at depth edges and pixels whose neighbourhood is mostly empty. Returns (depth mm, kept share)."""
    d = mm.astype(np.float32) / 1000.0
    d[(d < 0.3) | (d > max_depth)] = np.nan
    h, w = d.shape
    p = np.pad(d, 1, mode="edge")
    stack = np.stack([p[1 + dy:1 + dy + h, 1 + dx:1 + dx + w] for dy in (-1, 0, 1) for dx in (-1, 0, 1)])
    with np.errstate(all="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)  # all-NaN neighbourhoods
        med = np.nanmedian(stack, axis=0)
        jump = np.nanmax(np.abs(stack[[1, 3, 5, 7]] - med[None]), axis=0)
    ok = np.isfinite(d) & np.isfinite(med) & ~(jump > 0.03 + 0.04 * med)
    ok &= np.isfinite(stack).sum(axis=0) >= 7
    return np.where(ok, med * 1000.0, 0).astype(np.uint16), float(ok.mean())


def _drop_small_pieces(mesh, min_triangles: int = 300, min_share: float = 0.005):
    """Remove floating fragments: connected pieces under max(min_triangles, min_share * largest)."""
    clusters, counts, _ = mesh.cluster_connected_triangles()
    clusters, counts = np.asarray(clusters), np.asarray(counts)
    if len(counts):
        mesh.remove_triangles_by_mask(counts[clusters] < max(min_triangles, min_share * counts.max()))
        mesh.remove_unreferenced_vertices()
    return mesh


def write_trajectory(path: Path, points, times) -> None:
    """trajectory.json: camera positions in the map frame (metres) and seconds since the scan started."""
    pts = np.round(np.asarray(points, dtype=float), 3)
    t = np.asarray(times, dtype=float)
    t = np.round(t - (t[0] if len(t) else 0.0), 2)
    length = float(np.linalg.norm(np.diff(pts, axis=0), axis=1).sum()) if len(pts) > 1 else 0.0
    path.write_text(json.dumps({"points": pts.tolist(), "t": t.tolist(), "length_m": round(length, 2)}))


# Phone scan processing defaults (see from_capture). Tuned on a real Pixel scan against a LiDAR (MultiSet) reference.
# Measured on a real Pixel scan vs a LiDAR reference (MultiSet): planes + floor snap cut floor points more than
# 2 cm off from 66 % to 26 % and wall bending by 8 %; floor-calibrated depth helped floors a little but
# thickened walls every time (phone depth error is not a pure per-frame scale), so it is off by default.
CAPTURE_OPTIONS = {"max_depth": CAPTURE_MAX_DEPTH, "capture_check": True, "floor_calibrate": False, "regularize": True,
                   "snap_floor": True}


def from_capture(capture_json: Path, out_dir: Path, progress: Progress, options: dict | None = None) -> SourceResult:
    """Phone scan (RGB + depth + pose from the AR app's Scan mode) -> textured mesh, like MultiSet's output.

    Poses are WebXR camera-to-world matrices (column-major, x right, y up, looking down -z) in the
    session's local-floor space, which becomes the map frame. Steps: filter depth per frame, fuse with
    drift correction (frame-to-model ICP), keep surfaces seen in several frames, simplify, then bake a
    photo texture from the camera frames. Writes mesh.glb (display), textured_mesh.glb/.usdz, pointcloud.pcd.
    """
    from PIL import Image

    from . import exports, fusion, texture

    root = capture_json.parent
    cap = json.loads(capture_json.read_text())
    frames = cap["frames"]
    if not frames:
        raise ValueError("The capture has no frames")
    gl_to_cv = np.diag([1.0, -1.0, -1.0, 1.0])

    def pose_cv(fr):
        return np.array(fr["pose"], dtype=float).reshape(4, 4).T @ gl_to_cv

    opt = {**CAPTURE_OPTIONS, **(options or {})}
    depth_scale = {}  # frame index -> divide this frame's depth by it (floor calibration)
    dropped: set[int] = set()  # frame indexes rejected by the capture check

    def depth_frames(with_color=True):
        for k, fr in enumerate(frames):
            if k in dropped:
                continue
            w, h = int(fr["depthWidth"]), int(fr["depthHeight"])
            raw = np.frombuffer((root / fr["depth"]).read_bytes(), dtype="<u2").reshape(h, w)
            depth, kept = _filter_phone_depth(raw, opt["max_depth"])
            if kept < 0.15:
                continue
            color = (np.asarray(Image.open(root / fr["rgb"]).convert("RGB").resize((w, h), Image.BILINEAR)).copy()
                     if with_color else None)
            K = np.array([[fr["fx"], 0, fr["cx"]], [0, fr["fy"], fr["cy"]], [0, 0, 1]], dtype=float)
            if k in depth_scale:
                depth = np.clip(depth / depth_scale[k], 0, 65535).astype(np.uint16)
            T = pose_cv(fr)
            if with_color:
                fr["_used"] = True
            f = fusion.Frame(depth, color, K, T)
            f.key = k  # capture frame index (floor lock pass)
            yield f

    floor_info = check_info = None
    if opt["capture_check"] or opt["floor_calibrate"]:
        # Pass 1 (depth only): check the raw frames, then calibrate each frame's depth scale on the floor.
        first = list(depth_frames(with_color=False))
        if opt["capture_check"]:
            progress(0.06, "Checking capture quality")
            bad, check_info = fusion.capture_check(first)
            dropped.update(first[i].key for i in bad)
            first = [f for i, f in enumerate(first) if i not in bad]
        if opt["floor_calibrate"]:
            progress(0.08, "Calibrating depth on the floor")
            scales, floor_info = fusion.depth_scales(first)
            if floor_info.get("applied"):
                depth_scale.update({f.key: float(s) for f, s in zip(first, scales)})
        del first

    mesh, used, poses, corrector = fusion.fuse(depth_frames(), len(frames), progress, refine=True, max_depth=opt["max_depth"])
    if not used:
        raise ValueError("No usable depth frames. Use a phone with ARCore Depth and keep 0.5-3 m from surfaces.")
    if mesh is None or len(mesh.triangles) == 0:
        raise ValueError("Every surface was seen only once. Scan more slowly so views overlap.")
    progress(0.6, "Cleaning mesh")
    mesh.remove_degenerate_triangles()
    mesh = _drop_small_pieces(mesh)
    mesh = mesh.filter_smooth_taubin(number_of_iterations=5)
    if len(mesh.triangles) > 220_000:  # the photo texture carries the detail (MultiSet meshes are ~180k triangles)
        mesh = mesh.simplify_quadric_decimation(200_000)
        mesh.remove_degenerate_triangles()
        mesh.remove_unreferenced_vertices()
    V, Fc = np.asarray(mesh.vertices), np.asarray(mesh.triangles)
    used_frames = [fr for fr in frames if fr.get("_used")]
    if opt["regularize"]:
        progress(0.61, "Flattening walls and floors")
        mesh, planes = fusion.regularize_planes(mesh)
    floors_snapped = None
    if opt["snap_floor"]:
        mesh, floors_snapped = fusion.snap_floors(mesh)
    info = {"up_axis": "y", "scale": 1.0, "frames": len(frames), "frames_used": used,
            "drift_corrections": {"accepted": corrector.accepted, "rejected": corrector.rejected} if corrector else None,
            "capture_check": check_info, "depth_calibration": floor_info, "floors_snapped": floors_snapped, "options": opt}

    # Photo texture (falls back to vertex colours if anything goes wrong).
    textured = None
    views = []
    try:
        for fr, T in zip(used_frames, poses):
            img = np.asarray(Image.open(root / fr["rgb"]).convert("RGB"))
            sx, sy = img.shape[1] / fr["depthWidth"], img.shape[0] / fr["depthHeight"]
            K = np.array([[fr["fx"] * sx, 0, fr["cx"] * sx], [0, fr["fy"] * sy, fr["cy"] * sy], [0, 0, 1]], dtype=float)
            views.append(texture.View(img, K, T))
        textured = texture.bake(V, Fc, views, progress)
    except Exception as exc:  # keep the scan usable; report why the texture is missing
        info["texture_error"] = str(exc) or exc.__class__.__name__

    # Visual features for live localization (SpatialIQ VPS): keyframes along the corrected path.
    try:
        from ..localization import visual

        keys = visual.pick_keyframes(poses)

        def key_views():
            for i in keys:
                fr, T = used_frames[i], poses[i]
                img = np.asarray(Image.open(root / fr["rgb"]).convert("RGB"))
                w, h = int(fr["depthWidth"]), int(fr["depthHeight"])
                raw = np.frombuffer((root / fr["depth"]).read_bytes(), dtype="<u2").reshape(h, w)
                depth = _filter_phone_depth(raw)[0].astype(np.float32) / 1000.0
                sx, sy = img.shape[1] / w, img.shape[0] / h
                K = np.array([[fr["fx"] * sx, 0, fr["cx"] * sx], [0, fr["fy"] * sy, fr["cy"] * sy], [0, 0, 1]], dtype=float)
                yield visual.KeyView(img, K, depth, T)

        info["features"] = visual.build_feature_db(key_views(), len(keys), out_dir / visual.FEATURES_FILE, progress)
    except Exception as exc:  # the map still works with QR and depth matching
        info["features_error"] = str(exc) or exc.__class__.__name__

    # Objects in the photos (chairs, tables, TV, fridge, bed...) placed in 3D on the scan: objects.json.
    try:
        from . import objects

        if views and objects.available():
            found = objects.detect(V, Fc, views, progress)
            objects.write_objects(out_dir / objects.OBJECTS_FILE, found)
            counts: dict[str, int] = {}
            for o in found:
                counts[o["label"]] = counts.get(o["label"], 0) + 1
            info["objects"] = {"count": len(found), "classes": counts, "detector": objects.DETECTOR}
    except Exception as exc:  # detection is extra: the map works without it
        info["objects_error"] = str(exc) or exc.__class__.__name__

    progress(0.7, "Writing textured mesh")
    if textured is not None:
        exports.write_textured_glb(textured, out_dir / "textured_mesh.glb")
        shutil.copyfile(out_dir / "textured_mesh.glb", out_dir / "mesh.glb")
        info["usdz"] = exports.write_usdz(textured, out_dir / "textured_mesh.usdz")
        info["texture"] = {"size": int(textured.texture.shape[0]), "keyframes": len(texture.pick_keyframes(views))}
        res = SourceResult(V, Fc)
    else:
        res = _export_o3d_mesh(mesh, out_dir / "mesh.glb")
    cols = np.asarray(mesh.vertex_colors) if mesh.has_vertex_colors() else None
    exports.write_pcd(V, cols, out_dir / "pointcloud.pcd")
    res.info = info
    # Camera path for the editor (drift-corrected positions).
    write_trajectory(out_dir / "trajectory.json", [list(T[:3, 3]) for T in poses],
                     [fr.get("t", 0) / 1000.0 for fr in used_frames])
    # Full drift-corrected poses (OpenCV camera-to-world, capture frame) for optional Gaussian splat training.
    (out_dir / "camera_poses.json").write_text(json.dumps(
        {"frames": [{"rgb": fr["rgb"], "T": np.asarray(T).round(6).tolist()} for fr, T in zip(used_frames, poses)]}))
    if cap.get("coverage"):
        # Live on-phone classification (points.bin: float32 x, y, z, class 0 floor / 1 wall / 2 ceiling / 3 other).
        res.info["live_coverage"] = {k: v for k, v in cap["coverage"].items() if k != "points_file"}
        pts_file = root / cap["coverage"].get("points_file", "points.bin")
        if pts_file.exists():
            shutil.copyfile(pts_file, out_dir / "scan_points.bin")
    return res


# ---------------------------------------------------------------- 360 video (experimental)


def _equirect_to_pinhole(eq: np.ndarray, yaw_deg: float, pitch_deg: float, size: int, fov_deg: float = 90.0) -> np.ndarray:
    import cv2

    h, w = eq.shape[:2]
    f = size / (2 * np.tan(np.radians(fov_deg) / 2))
    u, v = np.meshgrid(np.arange(size) - size / 2 + 0.5, np.arange(size) - size / 2 + 0.5)
    dirs = np.stack([u / f, v / f, np.ones_like(u)], axis=-1)  # OpenCV camera: x right, y down, z forward
    yaw, pitch = np.radians(yaw_deg), np.radians(pitch_deg)
    ry = np.array([[np.cos(yaw), 0, np.sin(yaw)], [0, 1, 0], [-np.sin(yaw), 0, np.cos(yaw)]])
    rx = np.array([[1, 0, 0], [0, np.cos(pitch), -np.sin(pitch)], [0, np.sin(pitch), np.cos(pitch)]])
    d = dirs @ (ry @ rx).T
    lon = np.arctan2(d[..., 0], d[..., 2])
    lat = np.arcsin(np.clip(-d[..., 1] / np.linalg.norm(d, axis=-1), -1, 1))
    map_x = ((lon / (2 * np.pi) + 0.5) * w).astype(np.float32)
    map_y = ((0.5 - lat / np.pi) * h).astype(np.float32)
    return cv2.remap(eq, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)


def from_video360(src: Path, out_dir: Path, scale_height: float, progress: Progress) -> SourceResult:
    """Experimental: equirectangular 360 video -> COLMAP -> dense cloud -> mesh.

    Needs ffmpeg and COLMAP on PATH; the dense step needs COLMAP built with CUDA.
    Metric scale comes from the camera-height prior (`scale_height`, metres).
    """
    import cv2

    if src.suffix.lower() == ".insv":
        raise ValueError("Raw .insv is not supported yet. Export an equirectangular MP4 from Insta360 Studio.")
    for tool in ("ffmpeg", "colmap"):
        if not shutil.which(tool):
            raise RuntimeError(f"360 processing needs '{tool}' on the processing worker.")

    work = out_dir / "work360"
    eq_dir = work / "equirect"
    eq_dir.mkdir(parents=True, exist_ok=True)
    progress(0.05, "Extracting frames")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(src), "-vf", "fps=1.5", str(eq_dir / "%05d.jpg")], check=True)
    frames = sorted(eq_dir.glob("*.jpg"))
    if len(frames) < 10:
        raise ValueError("Too few frames; record at least 20 s of walking.")

    progress(0.15, f"Cutting {len(frames)} panoramas into pinhole views")
    size = 960
    img_dir = work / "images"
    views = [(yaw, 0.0) for yaw in (0, 90, 180, 270)] + [(0, -60.0)]
    for frame in frames:
        eq = cv2.imread(str(frame))
        for yaw, pitch in views:
            folder = img_dir / f"y{int(yaw)}_p{int(pitch)}"
            folder.mkdir(parents=True, exist_ok=True)
            cv2.imwrite(str(folder / frame.name), _equirect_to_pinhole(eq, yaw, pitch, size))

    f = size / 2  # 90 deg field of view
    db = work / "colmap.db"
    sparse = work / "sparse"
    dense = work / "dense"
    sparse.mkdir(exist_ok=True)

    def colmap(*args: str) -> None:
        subprocess.run(["colmap", *args], check=True, capture_output=True)

    progress(0.25, "COLMAP feature extraction")
    colmap("feature_extractor", "--database_path", str(db), "--image_path", str(img_dir),
           "--ImageReader.camera_model", "PINHOLE", "--ImageReader.single_camera_per_folder", "1",
           "--ImageReader.camera_params", f"{f},{f},{size / 2},{size / 2}")
    progress(0.35, "COLMAP matching")
    colmap("sequential_matcher", "--database_path", str(db), "--SequentialMatching.overlap", "15")
    progress(0.45, "COLMAP mapping")
    colmap("mapper", "--database_path", str(db), "--image_path", str(img_dir), "--output_path", str(sparse))
    model = sorted(sparse.iterdir())[0]
    progress(0.6, "COLMAP dense stereo (GPU)")
    colmap("image_undistorter", "--image_path", str(img_dir), "--input_path", str(model), "--output_path", str(dense))
    colmap("patch_match_stereo", "--workspace_path", str(dense))
    fused = dense / "fused.ply"
    colmap("stereo_fusion", "--workspace_path", str(dense), "--output_path", str(fused))
    (work / "txt").mkdir(exist_ok=True)
    colmap("model_converter", "--input_path", str(model), "--output_path", str(work / "txt"), "--output_type", "TXT")

    import open3d as o3d

    pcd = o3d.io.read_point_cloud(str(fused))
    points = np.asarray(pcd.points)
    colors = np.asarray(pcd.colors) if pcd.has_colors() else None
    normals = np.asarray(pcd.normals) if pcd.has_normals() else None

    # Gravity: the camera moves in a roughly horizontal plane at head height.
    centres = _colmap_camera_centres(work / "txt" / "images.txt")
    c0 = centres.mean(axis=0)
    _, _, vt = np.linalg.svd(centres - c0)
    up = vt[2]
    if np.median((points - c0) @ up) > 0:  # most points (floor, walls) below the camera
        up = -up
    rot = _rotation_to_y(up)
    points = (points - c0) @ rot.T
    if normals is not None:
        normals = normals @ rot.T
    # Floor = lowest dense horizontal layer; scale so the camera sits at scale_height.
    floor_y = float(np.percentile(points[:, 1], 2))
    s = scale_height / max(-floor_y, 1e-6)
    points = points * s
    points[:, 1] += scale_height  # floor at y = 0

    mesh = _poisson_mesh(points, colors, normals, progress)
    res = _export_o3d_mesh(mesh, out_dir / "mesh.glb")
    res.info = {"up_axis": "estimated", "scale": round(s, 4), "frames": len(frames), "scale_from": "camera height prior"}
    return res


def _colmap_camera_centres(images_txt: Path) -> np.ndarray:
    from scipy.spatial.transform import Rotation

    centres = []
    lines = [ln for ln in images_txt.read_text().splitlines() if ln and not ln.startswith("#")]
    for ln in lines[::2]:
        parts = ln.split()
        qw, qx, qy, qz, tx, ty, tz = map(float, parts[1:8])
        r = Rotation.from_quat([qx, qy, qz, qw]).as_matrix()
        centres.append(-r.T @ np.array([tx, ty, tz]))
    return np.array(centres)


def _rotation_to_y(up: np.ndarray) -> np.ndarray:
    """Rotation matrix taking unit vector `up` onto +Y."""
    up = up / np.linalg.norm(up)
    y = np.array([0.0, 1.0, 0.0])
    v = np.cross(up, y)
    c = float(up @ y)
    if np.linalg.norm(v) < 1e-9:
        return np.eye(3) if c > 0 else np.diag([1.0, -1.0, -1.0])
    vx = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3) + vx + vx @ vx * (1 / (1 + c))


# ---------------------------------------------------------------- merged scans


def from_merge(manifest: Path, out_dir: Path, progress: Progress) -> SourceResult:
    """Several processed scans (their mesh.glb files, already in metres and +Y up) combined into one
    map, each placed by its own 4x4 transform. merge.json: {"parts": [{"file", "matrix" (row-major 4x4), "name"}]}."""
    spec = json.loads(manifest.read_text())
    parts = spec.get("parts") or []
    if len(parts) < 2:
        raise ValueError("A merge needs at least two scans")
    verts, faces, placed, names = [], [], [], []
    count = 0
    for i, p in enumerate(parts):
        progress(0.05 + 0.25 * i / len(parts), f"Loading scan {i + 1} of {len(parts)}")
        path = manifest.parent / p["file"]
        if glb_compression(path) == "meshopt":  # merge copies buffers raw; it reads plain and Draco only
            convert_glb(path, path, "none")
        m = np.array(p["matrix"], dtype=float).reshape(4, 4)
        mesh = load_trimesh(path)
        verts.append(trimesh.transform_points(np.asarray(mesh.vertices), m))
        faces.append(np.asarray(mesh.faces) + count)
        count += len(mesh.vertices)
        placed.append((path, m))
        names.append(p.get("name") or p["file"])
    progress(0.32, "Writing merged display mesh")
    merge_glbs(placed, out_dir / "mesh.glb")
    # Visual features of the merged scans (scan_N.features.npz next to scan_N.glb), moved the same way.
    from ..localization.visual import FEATURES_FILE, merge_feature_dbs

    feats = merge_feature_dbs([(path.with_suffix(".features.npz"), m) for path, m in placed], out_dir / FEATURES_FILE)
    info = {"up_axis": "y", "scale": 1.0, "merged": names, **({"features": feats} if feats else {})}
    return SourceResult(np.vstack(verts), np.vstack(faces), info)
