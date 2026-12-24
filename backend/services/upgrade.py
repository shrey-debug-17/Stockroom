"""
Stock is worked out from receipts, challans and bills, which never change here. When the rules for
working it out change, each team's stock is brought up to date once, when the server starts.

2: products are known by the invoice line's code and named from its description; "returnable" is
   no longer a trial. Stock of older teams is built anew.
3: a challan is a trial, a return (RTS) or billed. Goods out on trial have left stock, and come back
   into it when they are returned. Every challan is worked out again where it stands, and the
   difference is added to the ledger, so no history is lost.
"""

import logging

from bson import ObjectId

from ..core import Actor
from . import bills
from .challans import apply_challan, is_return, parsed_of
from .stock import STOCK_VERSION, add_earlier_receipts

log = logging.getLogger("stockroom")


def rebuild_stock(db, team_id: ObjectId) -> dict:
    """Empties a team's stock and builds it again from its records."""
    db.stock_moves.delete_many({"teamId": team_id})
    db.products.delete_many({"teamId": team_id})
    db.stock.delete_many({"teamId": team_id})
    added = add_earlier_receipts(db, team_id)["added"]
    challans = sort_challans(db, team_id, {})
    replayed = bills.replay(db, team_id)
    db.teams.update_one({"_id": team_id}, {"$set": {"stockVersion": STOCK_VERSION}})
    return {"receipts": added, "challans": challans, "bills": replayed}


def sort_challans(db, team_id: ObjectId, which: dict) -> int:
    """
    Works out each of these challans again and brings stock in line with it. Running it again
    changes nothing. Returns come last, as they can close a trial that has another number.
    """
    found = list(db.challans.find({"teamId": team_id, **which}).sort([("date", 1), ("_id", 1)]))
    last = [c["_id"] for c in found if is_return(db, c)]
    for id in [*(c["_id"] for c in found if c["_id"] not in set(last)), *last]:

        def work(session, id=id) -> None:
            # Read here, not before: people may be working while this runs.
            c = db.challans.find_one({"_id": id}, session=session)
            if not c:
                return
            # Goods packed in the store left when their dispatch was confirmed, not when the register came.
            by = c["dispatch"]["at"] if (c.get("dispatch") or {}).get("status") == "confirmed" else c["updated"]
            actor = Actor(user_id=by["userId"], team_id=team_id, name=by["name"], role="member")
            apply_challan(db, session, actor, by, parsed_of(c), ObjectId(), from_upload=False)

        db.transaction(work)
    return len(found)


def upgrade_stock(db) -> list[str]:
    """Brings every team's stock up to today's rules. Run when the server starts; it carries on where it was cut off."""
    done = []
    for t in list(db.teams.find({"$or": [{"stockVersion": {"$exists": False}}, {"stockVersion": {"$lt": STOCK_VERSION}}]}, {"stockVersion": 1})):
        if t.get("stockVersion", 0) < 2:
            r = rebuild_stock(db, t["_id"])
            done.append(f"{r['receipts']} receipts, {r['challans']} challans")
        else:
            n = sort_challans(db, t["_id"], {})
            db.teams.update_one({"_id": t["_id"]}, {"$set": {"stockVersion": STOCK_VERSION}})
            done.append(f"{n} challans")
    # Uploaded to the previous version of the server in the moment this one was starting.
    for team_id in db.challans.distinct("teamId", {"kind": {"$exists": False}}):
        done.append(f"{sort_challans(db, team_id, {'kind': {'$exists': False}})} challans")
    return done
