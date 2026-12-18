"""Turns Stockroom's training export into a YOLO dataset.

    python prepare.py stockroom-box-training-2026-12-18.zip

Makes dataset/ with a train and a validation split (80/20, the same split every time for the
same photos) and dataset/data.yaml for train.py.
"""
import argparse
import csv
import io
import random
import shutil
import sys
import zipfile
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("export", help="the zip downloaded from Stockroom's Team page")
    parser.add_argument("--out", default="dataset", help="folder to create (default: dataset)")
    parser.add_argument("--val", type=float, default=0.2, help="share of photos kept back for checking (default: 0.2)")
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
        for photo_id in ids:
            split = "val" if photo_id in val else "train"
            (out / "images" / split / f"{photo_id}.jpg").write_bytes(zf.read(f"images/{photo_id}.jpg"))
            (out / "labels" / split / f"{photo_id}.txt").write_bytes(zf.read(f"labels/{photo_id}.txt"))
        (out / "photos.csv").write_bytes(zf.read("photos.csv"))

    (out / "data.yaml").write_text(
        f"path: {out.resolve().as_posix()}\ntrain: images/train\nval: images/val\nnames:\n  0: label\n", encoding="utf-8"
    )
    boxes = sum(int(r["boxes_marked"]) for r in rows)
    print(f"{len(ids)} photos, {boxes} marked labels: {len(ids) - n_val} for training, {n_val} kept back for checking.")
    print(f"Dataset written to {out}/. Next: python train.py")
    if len(ids) < 100:
        print(
            f"Note: {len(ids)} photos is few. A first model can be trained, but expect it to improve a lot "
            "with a few hundred. Its results on so few checking photos are rough."
        )


if __name__ == "__main__":
    main()
