"""
Stock is worked out from receipts and challans, which never change here. When the rules for
working it out change (how products are told apart, which challans count), each team's stock is
rebuilt once from those records. Rebuilding again gives the same result.

2: products are known by the invoice line's code and named from its description; "returnable" is
   no longer a trial.
"""

from bson import ObjectId

from ..core import Actor
from ..rules.challan_sheet import status_kind
from .challans import apply_challan
from .stock import add_earlier_receipts

STOCK_VERSION = 2


def rebuild_stock(db, team_id: ObjectId) -> dict:
    db.stock_moves.delete_many({"teamId": team_id})
    db.products.delete_many({"teamId": team_id})
    db.stock.delete_many({"teamId": team_id})
    added = add_earlier_receipts(db, team_id)["added"]
    challans = list(db.challans.find({"teamId": team_id}).sort([("date", 1), ("_id", 1)]))
    for c in challans:
        actor = Actor(user_id=c["updated"]["userId"], team_id=team_id, name=c["updated"]["name"], role="member")
        parsed = {
            "number": c["number"],
            "date": c["date"],
            "company": c["company"],
            "status": c["status"],
            "statusKind": status_kind(c["status"]),
            "salesPerson": c["salesPerson"],
            "lines": [{k: l[k] for k in ("key", "model", "qty", "serials", "rows", "note")} for l in c["lines"]],
        }
        db.transaction(lambda session, actor=actor, c=c, parsed=parsed: apply_challan(db, session, actor, c["updated"], parsed, c["importId"]))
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
