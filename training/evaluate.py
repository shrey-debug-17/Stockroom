"""Compares the trained model with Stockroom's own box count, on the photos kept back from training.

    python evaluate.py
    python evaluate.py --conf 0.4      # try another confidence threshold

The right count for each photo is the number of boxes a person marked. The app's own count is
what it found before the person corrected it. Keep whichever counts better.
"""
import argparse
import csv
from pathlib import Path

from ultralytics import YOLO


def summary(name: str, errors: list[int]) -> str:
    n = len(errors)
    exact = sum(e == 0 for e in errors) / n
    near = sum(abs(e) <= 1 for e in errors) / n
    mae = sum(abs(e) for e in errors) / n
    over = sum(e > 0 for e in errors)
    return f"{name:<16}{exact:>8.0%}{near:>10.0%}{mae:>10.2f}{over:>8}"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model", default="models/boxes-yolov8n.pt")
    parser.add_argument("--dataset", default="dataset")
    parser.add_argument("--conf", type=float, default=0.5, help="lowest confidence counted as an item (default 0.5)")
    parser.add_argument("--imgsz", type=int, default=640)
    parser.add_argument("--all", action="store_true", help="use every photo, not only those kept back (flatters the model)")
    args = parser.parse_args()

    root = Path(args.dataset)
    rows = {r["photo_id"]: r for r in csv.DictReader((root / "photos.csv").open(encoding="utf-8"))}
    splits = ("train", "val") if args.all else ("val",)
    images = sorted(p for s in splits for p in (root / "images" / s).glob("*.jpg") if not p.stem.endswith("-changed"))
    if not images:
        raise SystemExit("No checking photos. Run prepare.py first, with at least 2 photos.")

    model = YOLO(args.model)
    model_errors, app_errors = [], []
    print(f"{'photo':<26}{'marked':>8}{'app':>6}{'model':>7}")
    for image in images:
        row = rows[image.stem]
        truth = int(row["boxes_marked"])
        found = len(model.predict(str(image), conf=args.conf, iou=0.45, imgsz=args.imgsz, verbose=False)[0].boxes)
        model_errors.append(found - truth)
        app = row["boxes_found_by_app"]
        if app != "":
            app_errors.append(int(app) - truth)
        print(f"{image.stem:<26}{truth:>8}{app or '-':>6}{found:>7}")

    print(f"\n{'':<16}{'exact':>8}{'within 1':>10}{'avg off':>10}{'over':>8}")
    print(summary("Trained model", model_errors))
    if app_errors:
        print(summary("Stockroom now", app_errors))
    print(
        f"\n{len(images)} photos. 'over' counts photos where too many boxes were counted.\n"
        "Every photo here is one where Stockroom's count was corrected, so these are its hard\n"
        "cases: its numbers above are worse than its everyday accuracy. The model must beat it\n"
        "here clearly before it is worth putting into the app."
    )


if __name__ == "__main__":
    main()
