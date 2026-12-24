"""
Box photos are only needed while an item is being counted, so their contents are deleted to keep
the free database under its size limit. A photo goes 72 hours after upload, or once its item is
confirmed or removed, whichever is later. Dispatch photos are kept while their challan or bill is
being packed, then follow the same 72 hours. Invoices and bills are kept: they are the record of
what was billed. Uploads nothing refers to (such as an uploaded logo's original) go after 72 hours too.

Only the contents are deleted. The file record stays, so the duplicate-photo check and the history
still work, and the app shows that the photo was deleted rather than a broken image.
"""

import logging
import threading
from datetime import datetime, timedelta

from ..core import now as current_time
from .files import FileStore

log = logging.getLogger("stockroom")

KEEP_PHOTOS_FOR = timedelta(hours=72)
AT_ONCE = 500
KEEP_REGISTERS = 5
"""Copies of the uploaded challan register kept per team, to look back at. Older ones only take up space."""

KEEP_CORRECTED_PHOTOS = True
"""
While True, photos whose box count a person corrected by hand are never deleted: they are the
training data for a box-detection model (Team page, Box-count training data). Set it to False to
delete them after 72 hours like every other counted photo.
"""


def remove_old_photos(db, store: FileStore, now: datetime | None = None) -> int:
    now = now or current_time()
    removed, last = 0, None
    # Every old file is looked at, a few hundred at a time. Stopping after the first few hundred
    # would mean that once that many invoices are stored, no photo is ever deleted again.
    while True:
        query: dict = {"removedAt": {"$exists": False}, "uploaded.at": {"$lte": now - KEEP_PHOTOS_FOR}}
        if last:
            query["_id"] = {"$gt": last}
        old = list(db.files.find(query, {"_id": 1, "storageKey": 1}).sort("_id", 1).limit(AT_ONCE))
        if not old:
            return removed
        removed += _remove(db, store, old, now)
        last = old[-1]["_id"]


def _remove(db, store: FileStore, old: list[dict], now: datetime) -> int:
    """Deletes the contents of those files that nothing needs any more."""
    ids = [f["_id"] for f in old]
    invoices = list(db.invoices.find({"fileId": {"$in": ids}}, {"fileId": 1}))
    photos = list(db.photos.find({"fileId": {"$in": ids}}, {"_id": 1, "fileId": 1, "state": 1, "seedKey": 1, "boxesSeen.by": 1}))
    confirmed = {str(r["photoId"]) for r in db.receipts.find({"photoId": {"$in": [p["_id"] for p in photos]}, "status": "confirmed"}, {"photoId": 1})}
    keep = {str(i["fileId"]) for i in invoices if i.get("fileId")}
    # Dispatch photos are kept while the challan or bill is being packed, then go like box photos.
    for d in db.dispatches.find({"status": "packing", "photos.fileId": {"$in": ids}}, {"photos.fileId": 1}):
        keep.update(str(p["fileId"]) for p in d["photos"])
    for b in db.bills.find({"status": {"$ne": "discarded"}, "fileId": {"$in": ids}}, {"fileId": 1}):
        keep.add(str(b["fileId"]))
    for b in db.bills.find({"status": {"$ne": "discarded"}, "packing.photos.fileId": {"$in": ids}}, {"packing.photos.fileId": 1}):
        keep.update(str(p["fileId"]) for p in b["packing"]["photos"])
    for p in photos:
        done = p["state"] == "discarded" or str(p["_id"]) in confirmed
        corrected = KEEP_CORRECTED_PHOTOS and ((p.get("boxesSeen") or {}).get("by") == "marked") and p["state"] != "discarded"
        if not done or "seedKey" in p or corrected:
            keep.add(str(p["fileId"]))

    removed = 0
    for file in old:
        if str(file["_id"]) in keep:
            continue
        # Marked first: if the delete fails, nothing points at missing contents, and a later run
        # can't half-delete it again. The contents are then removed.
        marked = db.files.update_one({"_id": file["_id"], "removedAt": {"$exists": False}}, {"$set": {"removedAt": now}})
        if marked.modified_count == 0:
            continue
        try:
            store.remove(file["storageKey"])
        except Exception as error:  # noqa: BLE001
            log.error("Couldn't delete a photo's contents: %s", error)
        removed += 1
    return removed


def remove_old_registers(db) -> int:
    """
    Lets go of the file of each challan register upload but the last few. What each upload did
    stays on record. A register is sent again every day, whole, and would fill the free database.
    """
    removed = 0
    for team_id in db.challan_imports.distinct("teamId", {"workbook": {"$exists": True}}):
        kept = [i["_id"] for i in db.challan_imports.find({"teamId": team_id}, {"_id": 1}).sort("at.at", -1).limit(KEEP_REGISTERS)]
        removed += db.challan_imports.update_many({"teamId": team_id, "_id": {"$nin": kept}, "workbook": {"$exists": True}}, {"$unset": {"workbook": ""}}).modified_count
    return removed


def schedule_cleanup(ready, store: FileStore) -> threading.Event:
    """Runs the clean-up now and then every hour while the server is up. Set the event to stop it."""
    stop = threading.Event()

    def run() -> None:
        while not stop.is_set():
            try:
                n = remove_old_photos(ready(), store)
                if n > 0:
                    log.info("Deleted %d box %s older than 72 hours to save space.", n, "photo" if n == 1 else "photos")
                remove_old_registers(ready())
            except Exception as error:  # noqa: BLE001
                log.error("Photo clean-up failed: %s", error)
            stop.wait(60 * 60)

    threading.Thread(target=run, name="photo-cleanup", daemon=True).start()
    return stop
