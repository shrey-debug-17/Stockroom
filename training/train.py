"""Trains YOLOv8n to find carton labels, starting from the pretrained yolov8n.pt.

    python train.py                     # 100 rounds, GPU if there is one
    python train.py --epochs 30 --imgsz 640   # quicker, for a first try on a laptop
    python train.py --all               # learn from every photo, after checking with crossval.py

The best model is saved as models/boxes-yolov8n.pt, plus an ONNX copy that a browser can run.
"""
import argparse
import shutil
from pathlib import Path

from ultralytics import YOLO


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data", default="dataset/data.yaml")
    parser.add_argument("--epochs", type=int, default=100)
    parser.add_argument(
        "--imgsz", type=int, default=1024, help="labels on a tall stack are small, so photos are trained large (default 1024)"
    )
    parser.add_argument("--batch", type=int, default=8)
    parser.add_argument("--device", default=None, help="for example 0 for the first GPU, or cpu. Default: GPU if there is one")
    parser.add_argument(
        "--all", action="store_true", help="also learn from the photos kept back for checking. Its own scores then mean nothing"
    )
    args = parser.parse_args()
    if args.all:
        data = Path(args.data)
        everything = data.with_name("data_all.yaml")
        everything.write_text(
            data.read_text(encoding="utf-8").replace("train: images/train", "train: [images/train, images/val]"), encoding="utf-8"
        )
        args.data = str(everything)

    model = YOLO("yolov8n.pt")  # downloaded the first time
    model.train(
        data=args.data,
        epochs=args.epochs,
        imgsz=args.imgsz,
        batch=args.batch,
        device=args.device,
        patience=25,  # stop early once it stops improving
        project="runs",
        name="boxes",
        exist_ok=True,
        # Warehouse photos: stacks seen a little tilted, in shade or yellow light, from either side.
        degrees=10,
        fliplr=0.5,
        hsv_h=0.02,
        hsv_s=0.6,
        hsv_v=0.5,
        mosaic=1.0,
        close_mosaic=10,
        plots=True,
    )
    best = Path(model.trainer.best)
    Path("models").mkdir(exist_ok=True)
    target = Path("models/boxes-yolov8n.pt")
    shutil.copy(best, target)
    print(f"Model saved: {target}")
    try:
        onnx = YOLO(target).export(format="onnx", imgsz=args.imgsz, simplify=False)
        print(f"Browser copy saved: {onnx}")
    except Exception as error:  # the trained model above is still fine
        print(f"The ONNX copy wasn't made ({error}). Run: pip install onnx, then train again or export by hand.")
    print("Next: python evaluate.py, to compare it with Stockroom's own count.")


if __name__ == "__main__":
    main()
