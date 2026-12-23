"""Uploaded files: their records in MongoDB, and their bytes on disk or in GridFS."""

import hashlib
import logging
import os
import threading
import uuid
from pathlib import Path
from typing import Protocol

from bson import ObjectId
from gridfs.errors import NoFile

from ..core import Actor, invalid, object_id, stamp
from ..rules.js import re
from .pictures import jpeg_of

log = logging.getLogger("stockroom")

SMALL = ".small"
"""Ends the key of a photo's small copy, which stands beside the original and is deleted with it."""
SMALL_SIDE = 1000
SMALL_ENOUGH = 150_000
"""A photo of at most this many bytes is its own small copy."""


class FileStore(Protocol):
    """Where the raw bytes live. Implement this for S3, R2 or Azure Blob to move off local disk."""

    def put(self, key: str, data: bytes) -> None: ...
    def get(self, key: str) -> bytes: ...
    def remove(self, key: str) -> None:
        """Deletes the contents and their small copy. Deleting what is already gone is not an error."""


class LocalFileStore:
    """A private folder outside anything the web server serves."""

    def __init__(self, root: str):
        self.root = Path(root)

    def _path(self, key: str) -> Path:
        if not re.fullmatch(r"[a-f0-9]{24}/[a-f0-9-]{36}(?:\.small)?", key):
            raise ValueError("Invalid storage key")
        return self.root / key

    def put(self, key: str, data: bytes) -> None:
        target = self._path(key)
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(data)

    def get(self, key: str) -> bytes:
        return self._path(key).read_bytes()

    def remove(self, key: str) -> None:
        for name in (key, key + SMALL):
            self._path(name).unlink(missing_ok=True)


class MongoFileStore:
    """
    Keeps file contents in MongoDB, for hosts that wipe their disk on every restart. Contents are
    only reachable through the signed-in, team-checked file route, the same as on disk.
    """

    def __init__(self, bucket):
        self.bucket = bucket

    def put(self, key: str, data: bytes) -> None:
        self.bucket().upload_from_stream(key, data)

    def get(self, key: str) -> bytes:
        return self.bucket().open_download_stream_by_name(key).read()

    def remove(self, key: str) -> None:
        bucket = self.bucket()
        for f in bucket.find({"filename": {"$in": [key, key + SMALL]}}):
            try:
                bucket.delete(f._id)
            except Exception:  # noqa: BLE001 - already gone
                pass


def sniff(data: bytes) -> str | None:
    """Decided from the bytes themselves; the browser's claim about the type is not trusted."""
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if b"%PDF-" in data[:1024]:
        return "application/pdf"
    return None


def save_file(db, store: FileStore, actor: Actor, data: bytes, original_name: str) -> dict:
    if not data:
        raise invalid("That file is empty.")
    mime = sniff(data)
    if not mime:
        raise invalid("Use a JPEG, PNG, WebP or PDF file. iPhone HEIC photos need to be saved as JPEG first.")
    file = {
        "_id": ObjectId(),
        "teamId": actor.team_id,
        "storageKey": f"{actor.team_id}/{uuid.uuid4()}",
        "sha256": hashlib.sha256(data).hexdigest(),
        "mime": mime,
        "size": len(data),
        "originalName": re.sub(r"[\x00-\x1f\u202a-\u202e\u2066-\u2069]", "", original_name)[:200],
        "uploaded": stamp(actor),
    }
    store.put(file["storageKey"], data)
    try:
        db.files.insert_one(file)
    except Exception:
        # Without its record nobody could reach the contents or clean them up, so they go too.
        try:
            store.remove(file["storageKey"])
        except Exception:  # noqa: BLE001 - the database is likely gone; the first error says why
            pass
        raise
    return {"id": str(file["_id"]), "mime": mime}


def read_file_for(db, store: FileStore, actor: Actor, id: str) -> dict | None:
    oid = object_id(id)
    file = db.files.find_one({"_id": oid, "teamId": actor.team_id}) if oid else None
    if not file or file.get("removedAt"):
        return None
    return {"mime": file["mime"], "bytes": store.get(file["storageKey"])}


_making_small = threading.Lock()
"""One small copy at a time: whoever else asks for the same photo then finds it ready."""


def _stored_small(store: FileStore, key: str) -> bytes | None:
    try:
        return store.get(key + SMALL)
    except (FileNotFoundError, NoFile):
        return None


def small_copy(db, store: FileStore, file: dict) -> bytes | None:
    """
    A photo at the size a card on the screen shows it, a fifth or less of the download. Made the
    first time it's needed and kept. None when the photo itself will do, or can't be opened.
    """
    if not file["mime"].startswith("image/") or file["size"] <= SMALL_ENOUGH:
        return None
    key = file["storageKey"]
    small = _stored_small(store, key)
    if small is not None:
        return small
    with _making_small:
        small = _stored_small(store, key)
        if small is not None:
            return small
        try:
            small = jpeg_of(store.get(key), SMALL_SIDE, progressive=True)[0]
        except ValueError:
            return None
        try:
            store.put(key + SMALL, small)
            if db.files.find_one({"_id": file["_id"], "removedAt": {"$exists": True}}, {"_id": 1}):
                store.remove(key)  # the photo was deleted while its copy was being made
        except Exception as error:  # noqa: BLE001 - it can still be shown, and is made again next time
            log.error("Couldn't keep a photo's small copy: %s", error)
        return small


def make_small_copy(db, store: FileStore, id: str) -> None:
    """Right after a box photo is uploaded, so that it's ready before anyone opens the delivery."""
    try:
        file = db.files.find_one({"_id": ObjectId(id), "removedAt": {"$exists": False}}, {"mime": 1, "size": 1, "storageKey": 1})
        if file:
            small_copy(db, store, file)
    except Exception as error:  # noqa: BLE001 - it is made when the photo is first shown instead
        log.error("Couldn't make a photo's small copy: %s", error)


def read_small_for(db, store: FileStore, actor: Actor, id: str) -> dict | None:
    """The photo as a card shows it. Anything that isn't a photo comes as it is."""
    oid = object_id(id)
    file = db.files.find_one({"_id": oid, "teamId": actor.team_id}, {"mime": 1, "size": 1, "storageKey": 1, "removedAt": 1}) if oid else None
    if not file or file.get("removedAt"):
        return None
    small = small_copy(db, store, file)
    return {"mime": "image/jpeg", "bytes": small} if small is not None else {"mime": file["mime"], "bytes": store.get(file["storageKey"])}
