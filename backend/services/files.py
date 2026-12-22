"""Uploaded files: their records in MongoDB, and their bytes on disk or in GridFS."""

import hashlib
import os
import uuid
from pathlib import Path
from typing import Protocol

from bson import ObjectId

from ..core import Actor, invalid, object_id, stamp
from ..rules.js import re


class FileStore(Protocol):
    """Where the raw bytes live. Implement this for S3, R2 or Azure Blob to move off local disk."""

    def put(self, key: str, data: bytes) -> None: ...
    def get(self, key: str) -> bytes: ...
    def remove(self, key: str) -> None:
        """Deletes the contents. Deleting contents that are already gone is not an error."""


class LocalFileStore:
    """A private folder outside anything the web server serves."""

    def __init__(self, root: str):
        self.root = Path(root)

    def _path(self, key: str) -> Path:
        if not re.fullmatch(r"[a-f0-9]{24}/[a-f0-9-]{36}", key):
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
        self._path(key).unlink(missing_ok=True)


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
        for f in bucket.find({"filename": key}):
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
