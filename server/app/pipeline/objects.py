"""Object detection on scan photos -> objects placed in 3D (objects.json).

YOLOv4-tiny (Darknet weights, public domain) runs in OpenCV's DNN module on the keyframe photos.
Each detection is placed in 3D by casting a grid of rays from its box into the scanned mesh, then
sightings of the same object across photos are merged (same class, nearby): a light-weight version of
detect-then-track, where the camera poses replace a 2D tracker. Objects seen in fewer than two photos
are dropped as likely false positives.
"""

from __future__ import annotations

from pathlib import Path
from typing import Callable

import numpy as np

from .. import config

Progress = Callable[[float, str], None]
MODEL_DIR = config.ROOT / "tools" / "models"

# COCO classes worth knowing about indoors (others: people, animals, vehicles, food... are ignored).
INDOOR = {
    "chair", "couch", "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "microwave", "oven",
    "toaster", "sink", "refrigerator", "clock", "bench", "keyboard", "mouse", "book", "vase", "suitcase",
}
# Box-shaped objects whose faces can be flattened in the mesh.
BOXY = {"refrigerator", "oven", "microwave", "tv", "toaster"}
LABELS = {"tv": "TV / screen", "couch": "sofa", "dining table": "table", "potted plant": "plant"}

NEAR_SKIP_M = 0.35
_net = None


def _load():
    global _net
    if _net is None:
        import cv2

        net = cv2.dnn.readNetFromDarknet(str(MODEL_DIR / "yolov4-tiny.cfg"), str(MODEL_DIR / "yolov4-tiny.weights"))
        net.setPreferableBackend(cv2.dnn.DNN_BACKEND_OPENCV)
        net.setPreferableTarget(cv2.dnn.DNN_TARGET_CPU)
        names = (MODEL_DIR / "coco.names").read_text().strip().splitlines()
        _net = (net, net.getUnconnectedOutLayersNames(), names)
    return _net


def available() -> bool:
    return (MODEL_DIR / "yolov4-tiny.weights").exists() and (MODEL_DIR / "yolov4-tiny.cfg").exists()


def detect_2d(rgb: np.ndarray, min_conf: float = 0.35) -> list[tuple[str, float, tuple[float, float, float, float]]]:
    """[(class, confidence, (x, y, w, h) in pixels)] for indoor classes, after non-maximum suppression."""
    import cv2

    net, outs, names = _load()
    h, w = rgb.shape[:2]
    # 608 px input: tall objects in portrait photos (fridges, doors) are found more often than at 416.
    blob = cv2.dnn.blobFromImage(rgb, 1 / 255.0, (608, 608), swapRB=False, crop=False)  # Darknet wants RGB
    net.setInput(blob)
    boxes, confs, classes = [], [], []
    for out in net.forward(outs):
        for row in out:
            scores = row[5:]
            c = int(np.argmax(scores))
            conf = float(scores[c] * row[4]) if row[4] < 1 else float(scores[c])
            if conf < min_conf or names[c] not in INDOOR:
                continue
            cx, cy, bw, bh = row[0] * w, row[1] * h, row[2] * w, row[3] * h
            boxes.append([cx - bw / 2, cy - bh / 2, bw, bh])
            confs.append(conf)
            classes.append(names[c])
    keep = cv2.dnn.NMSBoxes(boxes, confs, min_conf, 0.45) if boxes else []
    return [(classes[i], confs[i], tuple(boxes[i])) for i in np.array(keep).reshape(-1)]


def detect(vertices: np.ndarray, faces: np.ndarray, views: list, progress: Progress, max_views: int = 60) -> list[dict]:
    """Objects in the map frame: [{id, class, label, confidence, views, center, size, min, max}]."""
    import open3d as o3d

    if not available() or not views:
        return []
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(vertices.astype(np.float32)), o3d.core.Tensor(faces.astype(np.uint32)))
    step = max(1, len(views) // max_views)
    sightings = []
    for n, v in enumerate(views[::step]):
        if n % 10 == 0:
            progress(0.69, f"Detecting objects in photos {n + 1}/{len(views[::step])}")
        for cls, conf, (x, y, bw, bh) in detect_2d(v.rgb):
            # Ray grid inside the box (inset 20 %: box edges often catch the background).
            us = np.linspace(x + 0.2 * bw, x + 0.8 * bw, 8)
            vs = np.linspace(y + 0.2 * bh, y + 0.8 * bh, 8)
            uu, vv = np.meshgrid(us, vs)
            d = np.stack([(uu.ravel() - v.K[0, 2]) / v.K[0, 0], (vv.ravel() - v.K[1, 2]) / v.K[1, 1], np.ones(uu.size)], 1)
            d = d @ v.t_wc[:3, :3].T
            d /= np.linalg.norm(d, axis=1, keepdims=True)
            # Start 35 cm out: a wall or a stray fragment right at the phone would otherwise catch every ray.
            o = np.tile(v.t_wc[:3, 3], (len(d), 1)) + d * NEAR_SKIP_M
            t = scene.cast_rays(o3d.core.Tensor(np.c_[o, d].astype(np.float32)))["t_hit"].numpy()
            ok = np.isfinite(t) & (t < 6.0)
            if ok.sum() < 12:
                continue
            P = o[ok] + d[ok] * t[ok, None]
            # Keep the dominant surface depth (drop rays that slipped past the object to the wall behind).
            dist = t[ok]
            P = P[np.abs(dist - np.median(dist)) < max(0.25, 0.2 * np.median(dist))]
            if len(P) < 8:
                continue
            sightings.append({"class": cls, "conf": conf, "center": np.median(P, 0),
                              "lo": np.percentile(P, 5, 0), "hi": np.percentile(P, 95, 0)})
    # Merge sightings of the same object: same class, centres within ~0.6 m (or the object's own size).
    objects: list[dict] = []
    for s in sorted(sightings, key=lambda s: -s["conf"]):
        for ob in objects:
            size = float(np.max(ob["hi"] - ob["lo"]))
            if ob["class"] == s["class"] and np.linalg.norm(ob["center"] - s["center"]) < max(0.6, 0.5 * size):
                ob["members"].append(s)
                ms = ob["members"]
                ob["center"] = np.median([m["center"] for m in ms], 0)
                ob["lo"] = np.median([m["lo"] for m in ms], 0)
                ob["hi"] = np.median([m["hi"] for m in ms], 0)
                break
        else:
            objects.append({"class": s["class"], "center": s["center"], "lo": s["lo"], "hi": s["hi"], "members": [s]})
    # Same spot, different classes (a fridge also read as a "chair"): keep the better-supported one.
    kept = [o for o in objects if len(o["members"]) >= 2]
    score = lambda o: sum(m["conf"] for m in o["members"])
    kept.sort(key=lambda o: -score(o))
    final: list[dict] = []
    for ob in kept:
        if all(np.linalg.norm(ob["center"] - f["center"]) > 0.4 or ob["class"] == f["class"] for f in final):
            final.append(ob)
    out = []
    for k, ob in enumerate(final):
        ms = ob["members"]
        conf = float(np.mean([m["conf"] for m in ms])) * min(1.0, len(ms) / 4)
        lo, hi = ob["lo"], ob["hi"]
        out.append({
            "id": f"obj{k}", "class": ob["class"], "label": LABELS.get(ob["class"], ob["class"]),
            "confidence": round(conf, 3), "views": len(ms), "boxy": ob["class"] in BOXY,
            "center": np.round(ob["center"], 3).tolist(), "size": np.round(np.maximum(hi - lo, 0.05), 3).tolist(),
            "min": np.round(lo, 3).tolist(), "max": np.round(hi, 3).tolist(),
        })
    out.sort(key=lambda o: -o["confidence"])
    return out


OBJECTS_FILE = "objects.json"
DETECTOR = "yolov4-tiny (COCO)"


def write_objects(path: Path, objects: list[dict]) -> None:
    import json

    path.write_text(json.dumps({"detector": DETECTOR, "objects": objects}))


def transform_objects(path: Path, m: np.ndarray) -> None:
    """Move detected objects with the map (placement): centres move; boxes are re-fitted around the moved corners."""
    import itertools
    import json

    if not path.exists():
        return
    data = json.loads(path.read_text())
    for o in data.get("objects", []):
        lo, hi = np.array(o["min"], float), np.array(o["max"], float)
        corners = np.array([[(lo, hi)[i][0], (lo, hi)[j][1], (lo, hi)[k][2]] for i, j, k in itertools.product((0, 1), repeat=3)])
        moved = corners @ m[:3, :3].T + m[:3, 3]
        c = np.array(o["center"], float) @ m[:3, :3].T + m[:3, 3]
        o["center"] = np.round(c, 3).tolist()
        o["min"] = np.round(moved.min(0), 3).tolist()
        o["max"] = np.round(moved.max(0), 3).tolist()
        o["size"] = np.round(np.maximum(moved.max(0) - moved.min(0), 0.05), 3).tolist()
    path.write_text(json.dumps(data))
