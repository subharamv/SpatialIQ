"""Auto-label live snaps with OWLv2 (open vocabulary, Apache-2.0): writes labels.json boxes (source=auto, ok=false)
for every snap of a map that has none yet. People then check them in the editor (Live data tab).

Runs in the experiment image (torch + transformers), not in the server image:
  docker run --rm -v <repo>/data:/data -v <repo>/server:/app/server -v <repo>/tools:/app/tools -e HF_HOME=/data/_compare/hf \
    -w /app/server --entrypoint python clovear-exp /app/tools/autolabel/owl_autolabel.py <map_id> [--all]
"""
import json
import sys
import time
from pathlib import Path

import torch
from PIL import Image
from transformers import Owlv2ForObjectDetection, Owlv2Processor

sys.path.insert(0, "/app/server")
from app import snaps  # noqa: E402  (CLASSES, paths; config reads CLOVEAR_DATA_DIR)

MODEL = "google/owlv2-base-patch16-ensemble"
THRESHOLD = 0.2
# Prompts that read better than the class name; the box keeps the class name.
PROMPTS = {"television": "tv screen", "tube light": "tube light on wall", "router": "wifi router", "mat": "floor mat"}


def iou(a, b):
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    ix, iy = max(0, min(ax + aw, bx + bw) - max(ax, bx)), max(0, min(ay + ah, by + bh) - max(ay, by))
    inter = ix * iy
    return inter / (aw * ah + bw * bh - inter + 1e-9)


def main():
    map_id = sys.argv[1]
    redo = "--all" in sys.argv
    classes = snaps.CLASSES
    torch.set_num_threads(16)
    proc, model = Owlv2Processor.from_pretrained(MODEL), Owlv2ForObjectDetection.from_pretrained(MODEL).eval()
    todo = [m for m in snaps.list_snaps(map_id) if redo or not m.get("labels")]
    print(f"{len(todo)} snaps to label")
    for n, meta in enumerate(todo):
        d = snaps.snaps_dir(map_id) / meta["id"]
        if not redo and (d / "labels.json").exists():
            continue
        img = Image.open(d / "image.jpg").convert("RGB")
        t = time.time()
        with torch.no_grad():
            out = model(**proc(text=[[PROMPTS.get(c, c) for c in classes]], images=img, return_tensors="pt"))
        side = max(img.size)  # OWLv2 pads to a square
        res = proc.post_process_object_detection(out, threshold=THRESHOLD, target_sizes=torch.tensor([[side, side]]))[0]
        found = []
        for s, l, b in sorted(zip(res["scores"].tolist(), res["labels"].tolist(), res["boxes"].tolist()), key=lambda r: -r[0]):
            x0, y0 = max(0.0, b[0]), max(0.0, b[1])
            x1, y1 = min(img.width, b[2]), min(img.height, b[3])
            box = [x0, y0, x1 - x0, y1 - y0]
            if box[2] < 8 or box[3] < 8 or any(iou(box, f["box"]) > 0.6 for f in found):
                continue  # one label per object: the strongest class wins
            found.append({"cls": classes[l], "box": [round(v, 1) for v in box], "score": round(s, 3), "source": "auto", "ok": False})
        keep = [b for b in snaps.load_labels(d) if b.get("source") == "user"] if redo else []
        (d / "labels.json").write_text(json.dumps(keep + found))
        print(f"{n + 1}/{len(todo)} {meta['id']}: {len(found)} boxes in {time.time() - t:.0f}s "
              + ", ".join(sorted({f['cls'] for f in found})), flush=True)


if __name__ == "__main__":
    main()
