"""Honest numbers from few photos: trains k models, each tested on photos it never saw.

    python crossval.py                  # 4 folds
    python crossval.py --folds 5 --epochs 30

With a few dozen photos, one train/check split leaves too few photos to judge by. Here every
photo is checked once, by a model trained on the others, and the counts are compared with what
a person marked and what Stockroom found by itself. Run prepare.py first.
"""
import argparse
import csv
import shutil
from pathlib import Path

from ultralytics import YOLO

from photos import add_changed_copies, folds

CONFS = (0.4, 0.5, 0.6)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dataset", default="dataset")
    parser.add_argument("--folds", type=int, default=4)
    parser.add_argument("--epochs", type=int, default=18)
    parser.add_argument("--imgsz", type=int, default=640)
    parser.add_argument("--batch", type=int, default=8)
    parser.add_argument("--device", default=None)
    args = parser.parse_args()

    root = Path(args.dataset)
    rows = {r["photo_id"]: r for r in csv.DictReader((root / "photos.csv").open(encoding="utf-8"))}
    images = sorted(root.glob("images/*/*.jpg"))
    images = [i for i in images if not i.stem.endswith("-changed")]
    sides = folds([i.stem for i in images], args.folds)
    work = Path("crossval")
    shutil.rmtree(work, ignore_errors=True)
    counts: dict[str, dict[float, int]] = {}

    for k in range(args.folds):
        held = [i for i in images if i.stem in sides[k]]
        fold = work / f"fold{k + 1}"
        for image in images:
            split = "val" if image in held else "train"
            for kind, path in (("images", image), ("labels", image.parent.parent.parent / "labels" / image.parent.name / f"{image.stem}.txt")):
                target = fold / kind / split / path.name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(path, target)
        add_changed_copies(fold / "images" / "train", fold / "labels" / "train", seed=k)
        (fold / "data.yaml").write_text(f"path: {fold.resolve().as_posix()}\ntrain: images/train\nval: images/val\nnames:\n  0: label\n", encoding="utf-8")
        print(f"\nFold {k + 1} of {args.folds}: training on {len(images) - len(held)} photos, checking {len(held)}.")
        model = YOLO("yolov8n.pt")
        model.train(
            data=str(fold / "data.yaml"), epochs=args.epochs, imgsz=args.imgsz, batch=args.batch, device=args.device,
            project=str(work / "runs"), name=f"fold{k + 1}", exist_ok=True, plots=False, verbose=False,
            degrees=8, fliplr=0.5, flipud=0.3, hsv_h=0.02, hsv_s=0.6, hsv_v=0.5, mosaic=1.0, close_mosaic=5, val=False,
        )
        best = YOLO(model.trainer.last)  # not the best on the photos it is tested with
        for image in held:
            boxes = best.predict(str(image), conf=min(CONFS), iou=0.45, imgsz=args.imgsz, verbose=False)[0].boxes
            scores = boxes.conf.tolist()
            counts[image.stem] = {c: sum(s >= c for s in scores) for c in CONFS}

    def line(name, errors):
        n = len(errors)
        return f"{name:<20}{sum(e == 0 for e in errors) / n:>8.0%}{sum(abs(e) <= 1 for e in errors) / n:>10.0%}{sum(abs(e) for e in errors) / n:>10.2f}"

    print(f"\n{'photo':<26}{'marked':>7}{'app':>6}" + "".join(f"{'model ' + str(c):>12}" for c in CONFS))
    for stem, found in counts.items():
        r = rows[stem]
        print(f"{stem:<26}{r['boxes_marked']:>7}{r['boxes_found_by_app'] or '-':>6}" + "".join(f"{found[c]:>12}" for c in CONFS))
    print(f"\n{'':<20}{'exact':>8}{'within 1':>10}{'avg off':>10}")
    truth = {s: int(rows[s]["boxes_marked"]) for s in counts}
    app = [int(rows[s]["boxes_found_by_app"]) - truth[s] for s in counts if rows[s]["boxes_found_by_app"] != ""]
    if app:
        print(line("Stockroom now", app))
    for c in CONFS:
        print(line(f"Model, conf {c}", [counts[s][c] - truth[s] for s in counts]))
    print(
        f"\n{len(counts)} photos, each counted by a model that never saw it. They are all photos whose\n"
        "count a person corrected, so they are Stockroom's hard cases, not its everyday accuracy."
    )


if __name__ == "__main__":
    main()
