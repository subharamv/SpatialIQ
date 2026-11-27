"""Live snaps: camera frames captured in AR (navigate mode, "Capture" button) with everything needed to test
live sync offline and to train object detection on the site's own things.

Each snap is one folder under data/maps/<map>/snaps/<id>/:
  image.jpg   the AR camera image
  meta.json   intrinsics, camera-to-AR pose, the AR->map fix at that moment (if any), burst id, note
  depth.bin   float32 depth grid (metres, row-major, size in meta.depth_size), optional
  cloud.bin   float32 xyz points in the AR frame: what auto-locate had collected over the last seconds, optional
  labels.json object boxes [{cls, box: [x, y, w, h] px, score, source: auto|user, ok}] (auto-labelled, then reviewed)

A burst is a few snaps taken ~0.6 s apart while the user pans: their relative AR poses are exact, which is what a
localizer must agree on over 3-8 s.
"""

from __future__ import annotations

import io
import json
import re
import shutil
import time
import zipfile
from pathlib import Path

import numpy as np

from . import config

SNAP_ID = re.compile(r"^[A-Za-z0-9_-]{6,40}$")

# Things worth knowing on a site: what the scan's photos are labelled with and what a custom detector learns.
CLASSES = [
    "door", "window", "table", "desk", "chair", "sofa", "bed", "cupboard", "wardrobe", "shelf", "cabinet",
    "refrigerator", "washing machine", "sewing machine", "microwave", "stove", "sink", "toilet", "television", "computer monitor",
    "laptop", "printer", "router", "ceiling fan", "pedestal fan", "wall fan", "ceiling light", "tube light", "lamp",
    "air conditioner", "light switch", "power socket", "electrical panel", "fire extinguisher", "exit sign",
    "whiteboard", "notice board", "clock", "mirror", "curtain", "curtain rod", "photo frame", "flower vase", "stool", "potted plant", "water dispenser", "staircase", "mat",
]


def snaps_dir(map_id: str) -> Path:
    return config.MAPS_DIR / map_id / "snaps"


def snap_dir(map_id: str, snap_id: str) -> Path:
    if not SNAP_ID.match(snap_id):
        raise KeyError(snap_id)
    d = snaps_dir(map_id) / snap_id
    if not (d / "meta.json").exists():
        raise KeyError(snap_id)
    return d


def save(map_id: str, snap_id: str, image: bytes, meta: dict, depth: bytes | None, cloud: bytes | None) -> dict:
    d = snaps_dir(map_id) / snap_id
    d.mkdir(parents=True, exist_ok=True)
    (d / "image.jpg").write_bytes(image)
    if depth:
        w, h = meta.get("depth_size") or (0, 0)
        if int(w) * int(h) * 4 != len(depth):
            raise ValueError("depth grid size does not match depth_size")
        (d / "depth.bin").write_bytes(depth)
    if cloud:
        if len(cloud) % 12:
            raise ValueError("cloud must be float32 xyz triples")
        (d / "cloud.bin").write_bytes(cloud)
    meta = {**meta, "id": snap_id, "created": time.time(), "has_depth": bool(depth),
            "cloud_points": len(cloud) // 12 if cloud else 0}
    (d / "meta.json").write_text(json.dumps(meta))
    return meta


def _summary(d: Path) -> dict:
    meta = json.loads((d / "meta.json").read_text())
    labels = load_labels(d)
    meta["labels"] = len(labels)
    meta["labels_reviewed"] = sum(1 for b in labels if b.get("source") == "user" or b.get("ok"))
    ok: dict[str, int] = {}
    for b in labels:
        if b.get("ok"):
            ok[b["cls"]] = ok.get(b["cls"], 0) + 1
    meta["classes_ok"] = ok
    if (d / "test.json").exists():
        meta["test"] = json.loads((d / "test.json").read_text())
    return meta


def list_snaps(map_id: str) -> list[dict]:
    root = snaps_dir(map_id)
    if not root.exists():
        return []
    out = [_summary(d) for d in root.iterdir() if (d / "meta.json").exists()]
    out.sort(key=lambda m: m.get("created", 0), reverse=True)
    return out


def load_labels(d: Path) -> list[dict]:
    p = d / "labels.json"
    return json.loads(p.read_text()) if p.exists() else []


def clean_labels(raw: list) -> list[dict]:
    out = []
    for b in raw:
        cls = str(b.get("cls", "")).strip().lower()[:40]
        box = [float(v) for v in b.get("box", [])][:4]
        if not cls or len(box) != 4 or box[2] <= 1 or box[3] <= 1:
            continue
        out.append({"cls": cls, "box": [round(v, 1) for v in box], "score": round(float(b.get("score", 1.0)), 3),
                    "source": "user" if b.get("source") == "user" else "auto", "ok": bool(b.get("ok", b.get("source") == "user"))})
    return out


def delete(map_id: str, snap_id: str) -> None:
    shutil.rmtree(snap_dir(map_id, snap_id))


def load_arrays(d: Path) -> tuple[dict, np.ndarray | None, np.ndarray | None]:
    meta = json.loads((d / "meta.json").read_text())
    depth = None
    if (d / "depth.bin").exists():
        w, h = meta["depth_size"]
        depth = np.fromfile(d / "depth.bin", np.float32).reshape(int(h), int(w))
    cloud = np.fromfile(d / "cloud.bin", np.float32).reshape(-1, 3) if (d / "cloud.bin").exists() else None
    return meta, depth, cloud


def export_yolo(map_id: str, reviewed_only: bool = True) -> bytes:
    """Dataset zip in YOLO format (images/, labels/ with class cx cy w h normalised, classes.txt)."""
    from PIL import Image

    names = list(CLASSES)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for meta in list_snaps(map_id):
            d = snaps_dir(map_id) / meta["id"]
            boxes = [b for b in load_labels(d) if b.get("ok") or not reviewed_only]
            if not boxes:
                continue
            with Image.open(d / "image.jpg") as im:
                W, H = im.size
            lines = []
            for b in boxes:
                if b["cls"] not in names:
                    names.append(b["cls"])
                x, y, w, h = b["box"]
                lines.append(f"{names.index(b['cls'])} {(x + w / 2) / W:.6f} {(y + h / 2) / H:.6f} {w / W:.6f} {h / H:.6f}")
            z.write(d / "image.jpg", f"images/{meta['id']}.jpg")
            z.writestr(f"labels/{meta['id']}.txt", "\n".join(lines) + "\n")
        z.writestr("classes.txt", "\n".join(names) + "\n")
    return buf.getvalue()
