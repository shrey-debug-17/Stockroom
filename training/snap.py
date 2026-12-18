"""Fits each marked box to the white label it was placed on.

When someone adds a box by tapping, Stockroom draws a box of a fixed size around the tap: on
the label, but larger or smaller than it and off-centre. A detector learns best from boxes that
fit the label, so prepare.py runs this on every mark. A mark with no clear label under it is
kept as it was.
"""
from __future__ import annotations

import cv2
import numpy as np

WORK = 1000  # long side the photo is analysed at


def whiteness(image: np.ndarray) -> np.ndarray:
    """0 to 255: bright and colourless. Labels are white; cardboard, tape and print are not."""
    # Neutralise a warm or cool light, so a cream-looking label still counts as white.
    high = np.percentile(image.reshape(-1, 3), 97, axis=0).clip(1, 255)
    balanced = np.clip(image.astype(np.float32) * (high.max() / high), 0, 255).astype(np.uint8)
    hsv = cv2.cvtColor(balanced, cv2.COLOR_BGR2HSV).astype(np.float32)
    return np.clip(hsv[..., 2] - 1.2 * hsv[..., 1], 0, 255).astype(np.uint8)


def _fit(white: np.ndarray, box: tuple[float, float, float, float]) -> tuple[float, float, float, float] | None:
    h, w = white.shape
    cx, cy, bw, bh = box[0] * w, box[1] * h, box[2] * w, box[3] * h
    grow = 1.0
    for _ in range(4):
        x0, x1 = int(max(0, cx - bw * grow)), int(min(w, cx + bw * grow))
        y0, y1 = int(max(0, cy - bh * grow)), int(min(h, cy + bh * grow))
        window = white[y0:y1, x0:x1]
        if window.size < 100:
            return None
        level, _ = cv2.threshold(window, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        mask = (window > max(level, 120)).astype(np.uint8)
        k = max(3, int(min(window.shape) * 0.02) | 1)
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((k, k), np.uint8))
        n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
        px, py = cx - x0, cy - y0
        best, best_key = None, None
        for i in range(1, n):
            x, y, ww, hh, area = stats[i]
            if area < 0.02 * bw * bh or ww < 6 or hh < 6:
                continue
            if area / (ww * hh) < 0.45 or max(ww / hh, hh / ww) > 6:
                continue  # not a solid patch: specks, tape edges, print
            dx = max(x - px, 0, px - (x + ww))
            dy = max(y - py, 0, py - (y + hh))
            distance = (dx * dx + dy * dy) ** 0.5
            if distance > 0.6 * (bw * bw + bh * bh) ** 0.5:
                continue
            key = (distance, -area)
            if best_key is None or key < best_key:
                best, best_key = (x, y, ww, hh), key
        if best is None:
            return None
        x, y, ww, hh = best
        touches = x <= 1 or y <= 1 or x + ww >= window.shape[1] - 1 or y + hh >= window.shape[0] - 1
        clipped = (x0 == 0 and x <= 1) or (y0 == 0 and y <= 1) or (x1 == w and x + ww >= window.shape[1] - 1) or (y1 == h and y + hh >= window.shape[0] - 1)
        if touches and not clipped:
            grow *= 2  # the label runs past the window: look wider
            continue
        return ((x0 + x + ww / 2) / w, (y0 + y + hh / 2) / h, ww / w, hh / h)
    return None


def snap(image: np.ndarray, boxes: list[tuple[float, float, float, float]]) -> list[tuple[tuple[float, float, float, float], bool]]:
    """Each box (cx, cy, w, h as fractions), fitted where a label was found; True if it moved.

    A fit is thrown away, keeping the mark as drawn, when it swallows another mark, runs off the
    photo while being much larger than the mark, or is far larger or smaller than the other
    labels fitted in the same photo.
    """
    scale = WORK / max(image.shape[:2])
    white = whiteness(cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA))
    fits = [_fit(white, box) for box in boxes]

    def inside(point, box):
        return abs(point[0] - box[0]) <= box[2] / 2 and abs(point[1] - box[1]) <= box[3] / 2

    def at_edge(box):
        return box[0] - box[2] / 2 <= 0.003 or box[1] - box[3] / 2 <= 0.003 or box[0] + box[2] / 2 >= 0.997 or box[1] + box[3] / 2 >= 0.997

    for i, fit in enumerate(fits):
        if fit is None:
            continue
        swallows = any(inside(other[:2], fit) for j, other in enumerate(boxes) if j != i)
        runs_off = at_edge(fit) and fit[2] * fit[3] > 3 * boxes[i][2] * boxes[i][3]
        if swallows or runs_off:
            fits[i] = None
    kept = [f for f in fits if f]
    if len(kept) < 3:
        return [(fit, True) if fit else (box, False) for fit, box in zip(fits, boxes)]
    # Labels in one photo are about the same size and shape.
    area = float(np.median([f[2] * f[3] for f in kept]))
    shape = float(np.median([np.log(f[2] / f[3]) for f in kept]))
    fits = [f if f and 0.4 * area <= f[2] * f[3] <= 2.5 * area and abs(np.log(f[2] / f[3]) - shape) <= np.log(2.5) else None for f in fits]
    # A mark that couldn't be fitted gets the typical label size, where it was placed.
    w = float(np.median([f[2] for f in fits if f])) if any(fits) else None
    h = float(np.median([f[3] for f in fits if f])) if any(fits) else None
    return [(fit, True) if fit else ((box[0], box[1], w, h), True) if w else (box, False) for fit, box in zip(fits, boxes)]


def draw(image: np.ndarray, before: list, after: list) -> np.ndarray:
    """A preview: grey where the mark was, yellow where it is now."""
    h, w = image.shape[:2]
    shown = image.copy()

    def rect(b):
        return (int((b[0] - b[2] / 2) * w), int((b[1] - b[3] / 2) * h)), (int((b[0] + b[2] / 2) * w), int((b[1] + b[3] / 2) * h))

    t = max(2, w // 400)
    for b in before:
        cv2.rectangle(shown, *rect(b), (160, 160, 160), t)
    for i, (b, _) in enumerate(after):
        p0, p1 = rect(b)
        cv2.rectangle(shown, p0, p1, (0, 210, 255), t)
        cv2.putText(shown, str(i + 1), (p0[0], max(p0[1] - 6, 20)), cv2.FONT_HERSHEY_SIMPLEX, w / 1200, (0, 0, 255), t)
    return shown
