"""Turns Stockroom's training export into a YOLO dataset.

    python prepare.py stockroom-box-training-2026-12-18.zip

Makes dataset/ with a train and a validation split (80/20, the same split every time for the
same photos) and dataset/data.yaml for train.py.

Boxes added by tapping are a fixed size, not fitted to the label, so each mark is first fitted
to what it stands on: the box the current model sees there (--model), or else the white label
under it (see snap.py). Photos of one stack stay on the same side of the split, and every
training photo gets a changed copy (see photos.py). Check dataset/preview/: grey is the mark as drawn,
yellow is what training uses.
"""
import argparse
import csv
import io
import shutil
import sys
import zipfile
from pathlib import Path

import cv2
import numpy as np

from photos import add_changed_copies, folds
from snap import draw, snap


def by_model(model, image: np.ndarray, boxes: list) -> list | None:
    """Each mark as the box the model sees under it. None unless every mark has one of its own."""
    h, w = image.shape[:2]
    seen = [(x / w, y / h, a / w, b / h) for x, y, a, b in model.predict(image, imgsz=640, conf=0.25, iou=0.45, verbose=False)[0].boxes.xywh.tolist()]
    out = []
    for box in boxes:
        under = [s for s in seen if abs(s[0] - box[0]) <= s[2] / 2 and abs(s[1] - box[1]) <= s[3] / 2]
        if not under:
            return None
        nearest = min(under, key=lambda s: (s[0] - box[0]) ** 2 + (s[1] - box[1]) ** 2)
        seen.remove(nearest)
        out.append((nearest, True))
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("export", help="the zip downloaded from Stockroom's Team page")
    parser.add_argument("--out", default="dataset", help="folder to create (default: dataset)")
    parser.add_argument("--val", type=float, default=0.2, help="share of photos kept back for checking (default: 0.2)")
    parser.add_argument("--no-snap", action="store_true", help="train on the marks exactly as drawn")
    parser.add_argument("--model", help="the model in use (boxes-yolov8n.pt), to fit the marks with")
    args = parser.parse_args()
    model = None
    if args.model:
        from ultralytics import YOLO

        model = YOLO(args.model)

    out = Path(args.out)
    if out.exists():
        shutil.rmtree(out)
    with zipfile.ZipFile(args.export) as zf:
        rows = list(csv.DictReader(io.TextIOWrapper(zf.open("photos.csv"), encoding="utf-8")))
        if not rows:
            sys.exit("The export has no photos.")
        ids = sorted(r["photo_id"] for r in rows)
        val = folds(ids, max(2, round(1 / args.val)))[0] if len(ids) >= 2 and args.val else set()
        n_val = len(val)
        for split in ("train", "val"):
            (out / "images" / split).mkdir(parents=True)
            (out / "labels" / split).mkdir(parents=True)
        (out / "preview").mkdir()
        fitted = total = 0
        for photo_id in ids:
            split = "val" if photo_id in val else "train"
            image_bytes = zf.read(f"images/{photo_id}.jpg")
            (out / "images" / split / f"{photo_id}.jpg").write_bytes(image_bytes)
            boxes = [tuple(map(float, l.split()[1:5])) for l in zf.read(f"labels/{photo_id}.txt").decode().splitlines() if l.strip()]
            result = [(b, False) for b in boxes]
            if boxes and not args.no_snap:
                image = cv2.imdecode(np.frombuffer(image_bytes, np.uint8), cv2.IMREAD_COLOR)
                result = (by_model(model, image, boxes) if model else None) or snap(image, boxes)
                preview = draw(image, boxes, result)
                scale = 1200 / max(preview.shape[:2])
                cv2.imwrite(str(out / "preview" / f"{photo_id}.jpg"), cv2.resize(preview, None, fx=scale, fy=scale))
            fitted += sum(moved for _, moved in result)
            total += len(result)
            lines = [f"0 {cx:.6f} {cy:.6f} {w:.6f} {h:.6f}" for (cx, cy, w, h), _ in result]
            (out / "labels" / split / f"{photo_id}.txt").write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
        add_changed_copies(out / "images" / "train", out / "labels" / "train")
        (out / "photos.csv").write_bytes(zf.read("photos.csv"))

    (out / "data.yaml").write_text(
        f"path: {out.resolve().as_posix()}\ntrain: images/train\nval: images/val\nnames:\n  0: label\n", encoding="utf-8"
    )
    boxes = sum(int(r["boxes_marked"]) for r in rows)
    print(f"{len(ids)} photos, {boxes} marked labels: {len(ids) - n_val} for training, {n_val} kept back for checking.")
    if not args.no_snap:
        print(f"{fitted} of {total} marks fitted to their label. Check {out}/preview/ before training.")
    print(f"Dataset written to {out}/. Next: python train.py")
    if len(ids) < 100:
        print(
            f"Note: {len(ids)} photos is few. A first model can be trained, but expect it to improve a lot "
            "with a few hundred. Its results on so few checking photos are rough."
        )


if __name__ == "__main__":
    main()
