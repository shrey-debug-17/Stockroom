"""
The owner's own backup, and how full the database is. A free database has neither: nothing copies
it, and once it is full, nothing more can be saved.

A backup is a zip with one file per collection, one record per line, as MongoDB's own tools write
it (Extended JSON), so it can be read without Stockroom. It holds everything the team recorded.
It leaves out photos and documents, which are large, and anything that opens the door: password
hashes, sessions, reset codes, the invite code and the email key. `python -m backend.restore` puts it back.
"""

import os
import tempfile
import zipfile

from bson import json_util

from ..core import Actor, AppError, iso, now

FREE_LIMIT = 512 * 1024 * 1024
"""What MongoDB Atlas allows on its free plan, counted as data plus indexes."""

SAVED = ("invoices", "batches", "photos", "receipts", "suppliers", "products", "stock", "stock_moves", "challans", "challan_imports", "dispatches", "bills", "files", "activity")
HIDDEN = {
    "teams": {"inviteCode": 0, "inviteExpiresAt": 0, "intake": 0},
    "users": {"passwordHash": 0, "reset": 0},
    # The register files themselves; what each upload changed is kept.
    "challan_imports": {"workbook": 0},
}


def make_backup(db, actor: Actor) -> str:
    """Writes the backup to a file and returns its path. Records are copied one at a time, so it stays small in memory."""
    fd, path = tempfile.mkstemp(suffix=".zip", prefix="stockroom-")
    try:
        with os.fdopen(fd, "wb") as out, zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zip:
            counts = {}
            for name, query in [("teams", {"_id": actor.team_id}), ("users", {"teamId": actor.team_id}), *((n, {"teamId": actor.team_id}) for n in SAVED)]:
                counts[name] = 0
                with zip.open(f"{name}.jsonl", "w") as file:
                    for record in getattr(db, name).find(query, HIDDEN.get(name)):
                        file.write(json_util.dumps(record, json_options=json_util.CANONICAL_JSON_OPTIONS, ensure_ascii=False).encode() + b"\n")
                        counts[name] += 1
            zip.writestr("backup.json", json_util.dumps({"app": "stockroom", "version": 1, "madeAt": iso(now()), "madeBy": actor.name, "counts": counts}, indent=1))
            zip.writestr(
                "README.txt",
                "A backup of one team's records in Stockroom: invoices, deliveries, receipts, stock, challans, trials, dispatches, bills and the activity log.\n"
                "Each .jsonl file has one record per line. Photos, invoice documents and passwords are not in it.\n"
                "To put it back into an empty database, whoever runs Stockroom uses: python -m backend.restore this-file.zip\n",
            )
    except BaseException:
        os.unlink(path)
        raise
    return path


def storage(db, actor: Actor) -> dict:
    """For the owner: how much of the free database is used, by everything in it, and how many photos and documents are stored."""
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can see this.")
    stats = db.db.command("dbStats")
    return {
        "used": int(stats["dataSize"] + stats["indexSize"]),
        "limit": FREE_LIMIT,
        "photos": db.files.count_documents({"teamId": actor.team_id, "removedAt": {"$exists": False}}),
    }
