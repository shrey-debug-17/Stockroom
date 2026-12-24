"""
Puts a team's backup back, for whoever runs Stockroom:

    python -m backend.restore stockroom-backup-2026-12-22.zip

It uses MONGODB_URI, from .env or the environment, and only adds a team that isn't there yet, so
it can't overwrite anything. Passwords aren't in a backup. At the end it prints a reset code for
the owner, who then makes codes for the others on the Team page.
"""

import sys
import zipfile

from bson import json_util

from .core import now
from .db import Database
from .env import load_env
from .services.auth import _new_invite, make_reset_code
from .services.backup import SAVED


def restore(db, path: str) -> tuple[dict, dict[str, int], str]:
    """Returns (the owner, records added by collection, the owner's reset code)."""
    with zipfile.ZipFile(path) as zip:

        def records(name: str):
            if f"{name}.jsonl" not in zip.namelist():
                return  # a backup made before Stockroom kept these
            with zip.open(f"{name}.jsonl") as file:
                for line in file:
                    if line.strip():
                        yield json_util.loads(line, json_options=json_util.CANONICAL_JSON_OPTIONS)

        team = next(records("teams"))
        users = list(records("users"))
        if db.teams.find_one({"_id": team["_id"]}, {"_id": 1}):
            raise ValueError("That team is already in this database. A backup is only put back into a database without it.")
        taken = db.users.find_one({"email": {"$in": [u["email"] for u in users]}}, {"email": 1})
        if taken:
            raise ValueError(f"{taken['email']} already has an account in this database.")
        counts: dict[str, int] = {}
        for name in SAVED:
            batch, counts[name] = [], 0
            for record in records(name):
                if name == "files":
                    # The contents aren't in the backup; the app then says so instead of showing a broken picture.
                    record.setdefault("removedAt", now())
                batch.append(record)
                if len(batch) == 500:
                    counts[name] += len(getattr(db, name).insert_many(batch).inserted_ids)
                    batch = []
            if batch:
                counts[name] += len(getattr(db, name).insert_many(batch).inserted_ids)
        # The people and the team last: until then nobody can sign in to half a team.
        for u in users:
            u["passwordHash"] = "scrypt$AA==$AA=="  # matches no password
        db.users.insert_many(users)
        db.teams.insert_one({**team, **_new_invite()})
    owner = next(u for u in users if u["role"] == "owner")
    code = make_reset_code(db, owner["_id"], {"userId": None, "name": "Backup restored", "at": now()})
    return owner, counts, code


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("Usage: python -m backend.restore stockroom-backup-2026-12-22.zip")
    try:
        env = load_env()
    except Exception as error:  # noqa: BLE001
        sys.exit(str(error))
    database = Database(env.mongo_uri, env.mongo_db)
    try:
        owner, counts, code = restore(database.ready(), sys.argv[1])
    except (ValueError, KeyError, StopIteration, OSError, zipfile.BadZipFile) as error:
        sys.exit(f"The backup wasn't put back: {error or 'it is not a Stockroom backup'}")
    finally:
        database.close()
    for name, n in counts.items():
        print(f"{name}: {n}")
    print(f"\nReset code for {owner['name']} ({owner['email']}): {code}")
    print('It works once, for 24 hours. On the sign-in page, tap "Forgot your password?".')


if __name__ == "__main__":
    main()
