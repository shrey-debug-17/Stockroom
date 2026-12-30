"""What prepare.py and crossval.py share: which photos belong together, and changed copies of them."""
from __future__ import annotations

import random
from pathlib import Path

import cv2
import numpy as np

APART = 10 * 60  # seconds


def together(photo_ids: list[str]) -> list[list[str]]:
    """
    Photos taken shortly after one another show the same stack. They stay on the same side of a test:
    a model that has seen a stack counts it again easily, which says nothing about the next delivery.
    An id starts with the time the photo was added.
    """
    groups: list[list[str]] = []
    for photo in sorted(photo_ids):
        if groups and int(photo[:8], 16) - int(groups[-1][-1][:8], 16) < APART and len(groups[-1]) < 8:
            groups[-1].append(photo)
        else:
            groups.append([photo])
    return groups


def folds(photo_ids: list[str], k: int, seed: int = 0) -> list[set[str]]:
    groups = together(photo_ids)
    random.Random(seed).shuffle(groups)
    out: list[set[str]] = [set() for _ in range(k)]
    for g in sorted(groups, key=len, reverse=True):
        min(out, key=len).update(g)
    return out


def add_changed_copies(images: Path, labels: Path, seed: int = 0) -> None:
    """One more copy of every photo: a quarter turn, other light, shadow from a side, blur, noise."""
    r = np.random.default_rng(seed)
    for path in sorted(images.glob("*.jpg")):
        image = cv2.imread(str(path))
        boxes = [[float(v) for v in line.split()[1:]] for line in (labels / f"{path.stem}.txt").read_text().splitlines()]
        for _ in range(int(r.choice([1, 3]))):
            image = cv2.rotate(image, cv2.ROTATE_90_CLOCKWISE)
            boxes = [[1 - y, x, h, w] for x, y, w, h in boxes]
        tint = np.array([r.uniform(0.85, 1.1), 1, r.uniform(0.9, 1.15)])
        image = np.clip(255 * (image / 255.0) ** r.uniform(0.6, 1.7) * tint, 0, 255)
        if r.random() < 0.5:
            light = np.linspace(r.uniform(0.45, 0.9), r.uniform(1, 1.25), image.shape[1])[None, :, None]
            image = image * (light if r.random() < 0.5 else light[:, ::-1])
        if r.random() < 0.35:
            k = int(r.choice([3, 5, 7]))
            image = cv2.GaussianBlur(image, (k, k), 0)
        if r.random() < 0.35:
            image = image + r.normal(0, r.uniform(4, 12), image.shape)
        name = f"{path.stem}-changed"
        cv2.imwrite(str(images / f"{name}.jpg"), np.clip(image, 0, 255).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, int(r.integers(60, 92))])
        (labels / f"{name}.txt").write_text("".join(f"0 {x:.6f} {y:.6f} {w:.6f} {h:.6f}\n" for x, y, w, h in boxes))
