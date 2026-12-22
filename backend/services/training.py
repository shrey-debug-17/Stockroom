"""
Photos whose box count a person corrected by hand, with the boxes they marked, exported in the
YOLO format a detection model trains on. See training/README.md.
"""

import os
import tempfile
import zipfile

from ..core import Actor, iso
from .cleanup import KEEP_CORRECTED_PHOTOS
from .files import FileStore
from .pictures import jpeg_of


def _corrected_photos(db, actor: Actor) -> list[tuple[dict, str]]:
    photos = list(
        db.photos.find({"teamId": actor.team_id, "boxesSeen.by": "marked", "state": {"$ne": "discarded"}, "fileId": {"$ne": None}}).sort("_id", 1)
    )
    files = {str(f["_id"]): f for f in db.files.find({"teamId": actor.team_id, "_id": {"$in": [p["fileId"] for p in photos]}}, {"_id": 1, "storageKey": 1, "removedAt": 1})}
    out = []
    for photo in photos:
        file = files.get(str(photo["fileId"]))
        if file and not file.get("removedAt"):
            out.append((photo, file["storageKey"]))
    return out


def training_stats(db, actor: Actor) -> dict:
    marked = db.photos.count_documents({"teamId": actor.team_id, "boxesSeen.by": "marked", "state": {"$ne": "discarded"}})
    return {"marked": marked, "stored": len(_corrected_photos(db, actor)), "keptForTraining": KEEP_CORRECTED_PHOTOS}


def _csv(value) -> str:
    text = str(value)
    # Excel runs a cell that starts with one of these as a formula. The mark in front keeps it as text.
    if text[:1] in ("=", "+", "-", "@") and not text[1:].replace(".", "", 1).isdigit():
        text = f"'{text}"
    return '"' + text.replace('"', '""') + '"' if any(c in text for c in '",\n\r') else text


def training_zip(db, store: FileStore, actor: Actor) -> tuple[str, int]:
    """Writes the zip to a file on disk, since the photos together can be larger than the memory. Returns (path, photos)."""
    rows = [",".join(["photo_id", "image", "boxes_marked", "boxes_found_by_app", "found_by", "product_code", "uploaded_at"])]
    count = 0
    fd, path = tempfile.mkstemp(suffix=".zip", prefix="stockroom-")
    try:
        with os.fdopen(fd, "wb") as out, zipfile.ZipFile(out, "w", compression=zipfile.ZIP_STORED) as zip:
            for photo, storage_key in _corrected_photos(db, actor):
                try:
                    # Turned upright as people see it, which is how the marks were drawn.
                    jpeg, _, _ = jpeg_of(store.get(storage_key), 2000, quality=92)
                except Exception:  # noqa: BLE001 - unreadable or already deleted: left out
                    continue
                id = str(photo["_id"])
                marks = (photo.get("boxesSeen") or {}).get("spots") or []
                # One class, 0 = carton label: centre x, centre y, width, height, all 0 to 1.
                labels = [" ".join(["0", *(f"{v:.6f}" for v in (m["x"] + m["w"] / 2, m["y"] + m["h"] / 2, m["w"], m["h"]))]) for m in marks]
                zip.writestr(f"images/{id}.jpg", jpeg)
                zip.writestr(f"labels/{id}.txt", "\n".join(labels) + ("\n" if labels else ""))
                auto = photo.get("autoSeen") or {}
                rows.append(
                    ",".join(
                        _csv(v)
                        for v in (id, f"images/{id}.jpg", len(marks), auto.get("count", ""), auto.get("by", ""), photo.get("productCode") or "", iso(photo["fileId"].generation_time))
                    )
                )
                count += 1
            zip.writestr("photos.csv", "\n".join(rows) + "\n")
            zip.writestr("classes.txt", "label\n")
            zip.writestr(
                "README.txt",
                "Stockroom box-count training data.\nimages/: photos whose box count a person corrected. labels/: the boxes they marked, YOLO format (class cx cy w h, 0 to 1).\nphotos.csv: the marked count and what the app found by itself, to compare a trained model with the app.\nTrain with the training/ folder in the Stockroom repository.\n",
            )
    except BaseException:
        os.unlink(path)
        raise
    return path, count
