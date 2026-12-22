"""
Stock is worked out from receipts and challans, which never change here. When the rules for
working it out change (how products are told apart, which challans count), each team's stock is
rebuilt once from those records. Rebuilding again gives the same result.

2: products are known by the invoice line's code and named from its description; "returnable" is
   no longer a trial.
"""

from bson import ObjectId

from ..core import Actor
from .challans import apply_challan, parsed_of
from .stock import STOCK_VERSION, add_earlier_receipts


def rebuild_stock(db, team_id: ObjectId) -> dict:
    db.stock_moves.delete_many({"teamId": team_id})
    db.products.delete_many({"teamId": team_id})
    db.stock.delete_many({"teamId": team_id})
    added = add_earlier_receipts(db, team_id)["added"]
    challans = [c["_id"] for c in db.challans.find({"teamId": team_id}, {"_id": 1}).sort([("date", 1), ("_id", 1)])]
    for id in challans:

        def work(session, id=id) -> None:
            # Read here, not before: people may be working while this runs.
            c = db.challans.find_one({"_id": id}, session=session)
            if not c:
                return
            # Goods packed in the store left when their dispatch was confirmed, not when the register came.
            by = c["dispatch"]["at"] if (c.get("dispatch") or {}).get("status") == "confirmed" else c["updated"]
            actor = Actor(user_id=by["userId"], team_id=team_id, name=by["name"], role="member")
            apply_challan(db, session, actor, by, parsed_of(c), c["importId"], from_upload=False)

        db.transaction(work)
    db.teams.update_one({"_id": team_id}, {"$set": {"stockVersion": STOCK_VERSION}})
    return {"receipts": added, "challans": len(challans)}


def upgrade_stock(db) -> list[str]:
    """Rebuilds stock for every team built with older rules. Run when the server starts."""
    teams = db.teams.find({"$or": [{"stockVersion": {"$exists": False}}, {"stockVersion": {"$lt": STOCK_VERSION}}]}, {"_id": 1})
    done = []
    for t in list(teams):
        r = rebuild_stock(db, t["_id"])
        done.append(f"{r['receipts']} receipts, {r['challans']} challans")
    return done
