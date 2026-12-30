"""
Photos whose box count a person corrected by hand, with the boxes they marked, exported in the
YOLO format a detection model trains on. See training/README.md.
"""

import io
import zipfile
from collections.abc import Iterator

from ..core import Actor, iso
from .cleanup import KEEP_CORRECTED_PHOTOS
from .files import FileStore
from .pictures import jpeg_of

LONG_SIDE = 2000
"""The size phones already send photos in (client/src/shrinkPhoto.ts)."""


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


class _Outbox(io.RawIOBase):
    """What the zip has written since it was last emptied. The zip goes back only within the file it is adding."""

    def __init__(self):
        self.sent = 0
        self.held = io.BytesIO()

    def seekable(self) -> bool:
        return True

    def writable(self) -> bool:
        return True

    def tell(self) -> int:
        return self.sent + self.held.tell()

    def seek(self, to: int, whence: int = 0) -> int:
        self.held.seek(to - self.sent if whence == 0 else to, whence)
        return self.tell()

    def write(self, data) -> int:
        return self.held.write(data)

    def empty(self) -> bytes:
        data = self.held.getvalue()
        self.sent += len(data)
        self.held = io.BytesIO()
        return data


def _upright_jpeg(data: bytes) -> bytes:
    """
    The photo upright, as people see it, which is how the marks were drawn. Phones send photos that
    way already, and those go out as they are: packing a hundred again takes this server minutes.
    """
    from PIL import Image

    with Image.open(io.BytesIO(data)) as image:
        if image.format == "JPEG" and max(image.size) <= LONG_SIDE and image.getexif().get(0x0112, 1) == 1:
            return data
    return jpeg_of(data, LONG_SIDE, quality=92)[0]


def training_zip(db, store: FileStore, actor: Actor) -> Iterator[bytes] | None:
    """
    The zip, photo by photo as it is made, so the download starts at once: a host gives up on an
    answer that stays silent until everything is packed. None when there is no photo.
    """
    photos = _corrected_photos(db, actor)
    return _packed(store, photos) if photos else None


def _packed(store: FileStore, photos: list[tuple[dict, str]]) -> Iterator[bytes]:
    rows = [",".join(["photo_id", "image", "boxes_marked", "boxes_found_by_app", "found_by", "product_code", "uploaded_at"])]
    out = _Outbox()
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_STORED) as zip:
        zip.writestr("classes.txt", "label\n")
        zip.writestr(
            "README.txt",
            "Stockroom box-count training data.\nimages/: photos whose box count a person corrected. labels/: the boxes they marked, YOLO format (class cx cy w h, 0 to 1).\nphotos.csv: the marked count and what the app found by itself, to compare a trained model with the app.\nTrain with the training/ folder in the Stockroom repository.\n",
        )
        yield out.empty()
        for photo, storage_key in photos:
            try:
                jpeg = _upright_jpeg(store.get(storage_key))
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
            yield out.empty()
        zip.writestr("photos.csv", "\n".join(rows) + "\n")
    yield out.empty()
