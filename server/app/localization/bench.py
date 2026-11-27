"""Run the live localizers on a captured snap (or a burst of them) and measure them.

Reference pose: the AR->map fix the phone had when the snap was taken (QR, a confirmed sync, or a manual
alignment). Without one, results can still be compared with each other across a burst: frames of one burst
share the AR session, so a correct localizer gives the same T_map_ar for all of them.
"""

from __future__ import annotations

import math
import time
from pathlib import Path

import numpy as np

from .. import snaps


def _cm(T: list[float] | None) -> np.ndarray | None:
    return None if T is None else np.array(T, dtype=float).reshape(4, 4).T


def pose_error(T_map_ar: np.ndarray, ref: np.ndarray, at_ar: np.ndarray) -> tuple[float, float]:
    """Position (m) and heading (deg) disagreement of two AR->map transforms, judged where the user stands."""
    p = (T_map_ar @ np.append(at_ar, 1))[:3]
    q = (ref @ np.append(at_ar, 1))[:3]
    R = T_map_ar[:3, :3] @ ref[:3, :3].T
    yaw = math.degrees(math.atan2(R[0, 2] - R[2, 0], R[0, 0] + R[2, 2]))
    return float(np.linalg.norm(p - q)), abs(yaw)


def run(snap_path: Path, features: Path | None, mesh: Path | None, key: tuple, floors: list[float]) -> dict:
    """Visual and geometric localization on one snap: time, result and error against the snap's reference."""
    from PIL import Image

    meta, _depth, cloud = snaps.load_arrays(snap_path)
    fx, fy, cx, cy = meta["K"]
    K = np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1]], dtype=float)
    T_ar_cam = _cm(meta["camera"])
    ref = _cm(meta.get("T_map_ar"))
    at = T_ar_cam[:3, 3]
    out: dict = {"reference": meta.get("localized_by") if ref is not None else None}

    def score(r: dict) -> dict:
        r = {k: v for k, v in r.items() if k != "T_map_ar"} | {"T_map_ar": r.get("T_map_ar")}
        if ref is not None and r.get("T_map_ar"):
            e, a = pose_error(_cm(r["T_map_ar"]), ref, at)
            r["error_m"], r["error_deg"] = round(e, 3), round(a, 2)
        return r

    if features is not None and features.exists():
        from . import visual

        rgb = np.asarray(Image.open(snap_path / "image.jpg").convert("RGB"))
        t = time.perf_counter()
        r = visual.localize(features, key, rgb, K, T_ar_cam)
        out["visual"] = score(r) | {"seconds": round(time.perf_counter() - t, 2)}
    if mesh is not None and mesh.exists() and cloud is not None and len(cloud) >= 500:
        from . import geometric

        t = time.perf_counter()
        r = geometric.localize(mesh, key, cloud, None, floors)
        out["geometric"] = score(r) | {"seconds": round(time.perf_counter() - t, 2)}
        if ref is not None:  # tracking from a nearby start: what keeps the sync once found
            T0 = ref.copy()
            T0[:3, 3] += [0.3, 0, -0.2]
            t = time.perf_counter()
            r = geometric.localize(mesh, key, cloud, T0, floors)
            out["geometric_track"] = score(r) | {"seconds": round(time.perf_counter() - t, 2)}
    return out
