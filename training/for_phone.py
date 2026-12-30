"""Puts a trained model into the app: python for_phone.py models/boxes-yolov8n.pt

Writes client/src/ocr/items-model.bin, an ONNX file with its weights stored at half precision. They
are widened again when the phone loads it, so it counts the same and is half the download.
"""
import argparse
import shutil
import tempfile
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper
from ultralytics import YOLO

APP = Path(__file__).resolve().parent.parent / "client" / "src" / "ocr" / "items-model.bin"


def halved(model: onnx.ModelProto) -> onnx.ModelProto:
    graph = model.graph
    casts = []
    for weights in list(graph.initializer):
        if weights.data_type != TensorProto.FLOAT or np.prod(weights.dims) < 256:
            continue
        name = weights.name
        small = numpy_helper.from_array(numpy_helper.to_array(weights).astype(np.float16), f"{name}_half")
        graph.initializer.remove(weights)
        graph.initializer.append(small)
        casts.append(helper.make_node("Cast", [small.name], [name], to=TensorProto.FLOAT, name=f"{name}_widen"))
    for node in reversed(casts):
        graph.node.insert(0, node)
    onnx.checker.check_model(model)
    return model


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("model")
    parser.add_argument("--out", default=str(APP))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(folder) / "model.pt"
        shutil.copy(args.model, copy)
        # The side is the one in client/src/ocr/detections.ts.
        exported = YOLO(copy).export(format="onnx", imgsz=640, opset=17, simplify=False, nms=False)
        Path(args.out).write_bytes(halved(onnx.load(exported)).SerializeToString())
    print(f"{args.out}: {Path(args.out).stat().st_size / 1e6:.1f} MB. Build and deploy the app to use it.")


if __name__ == "__main__":
    main()
