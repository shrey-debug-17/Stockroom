"""Turns Stockroom's training export into a YOLO dataset.

    python prepare.py stockroom-box-training-2026-12-18.zip

Makes dataset/ with a train and a validation split (80/20, the same split every time for the
same photos) and dataset/data.yaml for train.py.

Boxes added by tapping are a fixed size, not fitted to the label, so each mark is first fitted
to the white label under it (see snap.py). Check dataset/preview/: grey is the mark as drawn,
yellow is what training uses.
"""
import argparse
import csv
import io
import random
import shutil
import sys
import zipfile
from pathlib import Path

import cv2
import numpy as np

from snap import draw, snap


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("export", help="the zip downloaded from Stockroom's Team page")
    parser.add_argument("--out", default="dataset", help="folder to create (default: dataset)")
    parser.add_argument("--val", type=float, default=0.2, help="share of photos kept back for checking (default: 0.2)")
    parser.add_argument("--no-snap", action="store_true", help="train on the marks exactly as drawn")
    args = parser.parse_args()

    out = Path(args.out)
    if out.exists():
        shutil.rmtree(out)
    with zipfile.ZipFile(args.export) as zf:
        rows = list(csv.DictReader(io.TextIOWrapper(zf.open("photos.csv"), encoding="utf-8")))
        if not rows:
            sys.exit("The export has no photos.")
        ids = sorted(r["photo_id"] for r in rows)
        random.Random(0).shuffle(ids)
        n_val = max(1, round(len(ids) * args.val)) if len(ids) >= 2 else 0
        val = set(ids[:n_val])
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
                result = snap(image, boxes)
                preview = draw(image, boxes, result)
                scale = 1200 / max(preview.shape[:2])
                cv2.imwrite(str(out / "preview" / f"{photo_id}.jpg"), cv2.resize(preview, None, fx=scale, fy=scale))
            fitted += sum(moved for _, moved in result)
            total += len(result)
            lines = [f"0 {cx:.6f} {cy:.6f} {w:.6f} {h:.6f}" for (cx, cy, w, h), _ in result]
            (out / "labels" / split / f"{photo_id}.txt").write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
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
