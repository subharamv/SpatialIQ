"""Score OWLv2 against reviewed boxes (ok=true) of a map's live snaps: per-class recall / precision at IoU 0.5.
Shows which object types the open-vocabulary model already handles on this site and which need training."""
import json
import sys
import time
from collections import defaultdict

import torch
from PIL import Image
from transformers import Owlv2ForObjectDetection, Owlv2Processor

sys.path.insert(0, "/app/server")
sys.path.insert(0, "/app/tools/autolabel")
from app import snaps  # noqa: E402
from owl_autolabel import MODEL, PROMPTS, iou  # noqa: E402

map_id = sys.argv[1]
thr = float(sys.argv[2]) if len(sys.argv) > 2 else 0.2
torch.set_num_threads(16)
proc, model = Owlv2Processor.from_pretrained(MODEL), Owlv2ForObjectDetection.from_pretrained(MODEL).eval()
gt_all = [(m["id"], [b for b in snaps.load_labels(snaps.snaps_dir(map_id) / m["id"]) if b.get("ok")]) for m in snaps.list_snaps(map_id)]
classes = sorted({b["cls"] for _, g in gt_all for b in g} | set(snaps.CLASSES))
tp, fn, fp = defaultdict(int), defaultdict(int), defaultdict(int)
for sid, gt in gt_all:
    img = Image.open(snaps.snaps_dir(map_id) / sid / "image.jpg").convert("RGB")
    t = time.time()
    with torch.no_grad():
        out = model(**proc(text=[[PROMPTS.get(c, c) for c in classes]], images=img, return_tensors="pt"))
    side = max(img.size)
    r = proc.post_process_object_detection(out, threshold=thr, target_sizes=torch.tensor([[side, side]]))[0]
    pred = []
    for s, l, b in sorted(zip(r["scores"].tolist(), r["labels"].tolist(), r["boxes"].tolist()), key=lambda x: -x[0]):
        box = [max(0, b[0]), max(0, b[1]), min(img.width, b[2]) - max(0, b[0]), min(img.height, b[3]) - max(0, b[1])]
        if box[2] > 8 and box[3] > 8 and not any(iou(box, p[1]) > 0.6 for p in pred):
            pred.append((classes[l], box))
    used = set()
    for g in gt:
        hit = next((i for i, (c, b) in enumerate(pred) if i not in used and c == g["cls"] and iou(b, g["box"]) >= 0.5), None)
        if hit is None:
            fn[g["cls"]] += 1
        else:
            used.add(hit)
            tp[g["cls"]] += 1
    for i, (c, _) in enumerate(pred):
        if i not in used:
            fp[c] += 1
    print(f"{sid}: {len(gt)} reviewed, {len(pred)} predicted, {time.time() - t:.0f}s", flush=True)
print(f"\nthreshold {thr}\n{'class':16s} found/total  recall  wrong  precision")
for c in sorted(set(tp) | set(fn) | set(fp), key=lambda c: -(tp[c] + fn[c])):
    n = tp[c] + fn[c]
    rec = tp[c] / n if n else 0
    prec = tp[c] / (tp[c] + fp[c]) if tp[c] + fp[c] else 0
    print(f"{c:16s} {tp[c]:3d}/{n:<3d}      {rec:5.0%}  {fp[c]:5d}  {prec:6.0%}")
T, N, F = sum(tp.values()), sum(tp.values()) + sum(fn.values()), sum(fp.values())
print(f"{'ALL':16s} {T:3d}/{N:<3d}      {T / max(N, 1):5.0%}  {F:5d}  {T / max(T + F, 1):6.0%}")
