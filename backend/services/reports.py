"""What needs attention, products across invoices, and everything one invoice's report shows."""

from bson import ObjectId

from ..core import Actor
from ..rules.quantity import round_qty
from ..rules.reconcile import group_lines, product_key
from .collate import text_key
from .invoices import MAX_INVOICES, all_summaries, find_invoice, line_views, received_by_line

SHOWN = 6


def overview(db, actor: Actor) -> dict:
    """Things that need someone to act, with a few examples of each to open directly."""
    invoices = all_summaries(db, actor)
    waiting = list(db.batches.find({"teamId": actor.team_id, "invoiceId": None, "sample": False}).sort("createdAt", -1))
    photos = list(db.photos.find({"teamId": actor.team_id, "seedKey": {"$exists": False}, "state": {"$ne": "discarded"}}, {"batchId": 1}))
    counted = {str(i) for i in db.receipts.distinct("photoId", {"teamId": actor.team_id, "status": "confirmed"})}
    # Deliveries without an invoice are listed as waiting for one; they can't be counted yet.
    unlinked = {str(b["_id"]) for b in waiting}
    uncounted_by_batch: dict[str, int] = {}
    for p in photos:
        if str(p["_id"]) in counted or str(p["batchId"]) in unlinked:
            continue
        uncounted_by_batch[str(p["batchId"])] = uncounted_by_batch.get(str(p["batchId"]), 0) + 1
    items_by_batch: dict[str, int] = {}
    for p in photos:
        items_by_batch[str(p["batchId"])] = items_by_batch.get(str(p["batchId"]), 0) + 1
    batch_names = {
        str(b["_id"]): b["name"]
        for b in db.batches.find({"teamId": actor.team_id, "sample": False, "_id": {"$in": [ObjectId(i) for i in uncounted_by_batch]}})
    }

    confirmed = [i for i in invoices if i["status"] == "confirmed"]

    def pick(items: list) -> dict:
        return {"count": len(items), "shown": items[:SHOWN]}

    def ref(i: dict) -> dict:
        return {"id": i["id"], "invoiceNumber": i["invoiceNumber"], "supplier": i["supplier"], "totals": i["totals"]}

    return {
        "toReview": pick([ref(i) for i in invoices if i["status"] == "draft"]),
        "uncounted": pick([{"id": id, "name": batch_names[id], "items": n} for id, n in uncounted_by_batch.items() if id in batch_names]),
        "waitingForInvoice": pick(
            [{"id": str(b["_id"]), "name": b["name"], "items": items_by_batch[str(b["_id"])]} for b in waiting if str(b["_id"]) in items_by_batch]
        ),
        "toSort": db.challans.count_documents({"teamId": actor.team_id, "ask": True}),
        "toBill": _to_bill(db, actor),
        "excess": pick([ref(i) for i in confirmed if i["progress"] == "excess"]),
        "pending": pick([ref(i) for i in confirmed if i["progress"] in ("partial", "not-started")]),
    }


def _to_bill(db, actor: Actor) -> dict:
    """Trials the register shows as billed, whose bill nobody has uploaded yet."""
    mine = {"teamId": actor.team_id, "trial.state": "bill"}
    shown = db.challans.find(mine, {"number": 1, "company": 1}).sort([("trial.since", 1), ("_id", 1)]).limit(SHOWN)
    return {"count": db.challans.count_documents(mine), "shown": [{"id": str(c["_id"]), "number": c["number"], "company": c["company"]} for c in shown]}


def products(db, actor: Actor) -> list[dict]:
    """Every product across confirmed invoices, with its ordered and received units added up."""
    fields = {"lines._id": 1, "lines.productCode": 1, "lines.description": 1, "lines.orderedQty": 1, "lines.unit": 1}
    invoices = list(db.invoices.find({"teamId": actor.team_id, "status": "confirmed"}, fields).sort("updatedAt", -1).limit(MAX_INVOICES))
    received = received_by_line(db, actor, None)
    rows: dict[str, dict] = {}
    for invoice in invoices:
        for line in line_views(invoice, received):
            key = product_key(line)
            row = rows.get(key) or {"productCode": line["productCode"], "description": line["description"], "invoices": set(), "ordered": 0, "received": 0, "pending": 0, "excess": 0}
            row["description"] = row["description"] or line["description"]
            row["invoices"].add(str(invoice["_id"]))
            for k in ("ordered", "received", "pending", "excess"):
                row[k] = round_qty(row[k] + line["balance"][k])
            rows[key] = row
    out = [{**{k: v for k, v in r.items() if k != "invoices"}, "invoiceCount": len(r["invoices"])} for r in rows.values()]
    out.sort(key=lambda r: (-r["pending"], text_key(r["productCode"] or r["description"])))
    return out


def invoice_report(db, actor: Actor, id: ObjectId) -> dict:
    """Everything one invoice's report shows: header, lines, product groups, receipts and files."""
    invoice = find_invoice(db, actor, id)
    received = received_by_line(db, actor, [id])
    receipts = list(db.receipts.find({"teamId": actor.team_id, "invoiceId": id}).sort("confirmed.at", 1))
    batches = list(db.batches.find({"teamId": actor.team_id, "invoiceId": id}))
    photos = list(db.photos.find({"teamId": actor.team_id, "_id": {"$in": [r["photoId"] for r in receipts]}}))
    photo_by_id = {str(p["_id"]): p for p in photos}
    gone = {
        str(f["_id"])
        for f in db.files.find({"teamId": actor.team_id, "_id": {"$in": [p["fileId"] for p in photos if p.get("fileId")]}, "removedAt": {"$exists": True}}, {"_id": 1})
    }

    def photo_of(photo_id: ObjectId):
        file_id = (photo_by_id.get(str(photo_id)) or {}).get("fileId")
        return file_id if file_id and str(file_id) not in gone else None

    batch_name = {str(b["_id"]): b["name"] for b in batches}
    line_number = {str(l["_id"]): i + 1 for i, l in enumerate(invoice["lines"])}
    lines = line_views(invoice, received)

    def removed(r: dict) -> bool:
        file_id = (photo_by_id.get(str(r["photoId"])) or {}).get("fileId")
        return bool(file_id) and str(file_id) in gone

    return {
        "invoice": {
            "id": str(invoice["_id"]),
            "status": invoice["status"],
            "supplier": invoice["supplier"],
            "invoiceNumber": invoice["invoiceNumber"],
            "invoiceDate": invoice["invoiceDate"],
            "fileId": invoice.get("fileId"),
            "createdBy": invoice["created"]["name"],
            "confirmed": next((h for h in reversed(invoice["history"]) if h["action"] == "confirmed"), None),
        },
        "lines": [{**l, "number": i + 1} for i, l in enumerate(lines)],
        # How many box photos were deleted after 72 hours to save space.
        "photosRemoved": sum(1 for r in receipts if removed(r)),
        "products": [{"productCode": g["productCode"], "description": g["description"], "lineCount": len(g["lines"]), "balance": g["balance"]} for g in group_lines(lines)],
        "receipts": [
            {
                "status": r["status"],
                "productCode": r["productCode"],
                "productName": r["productName"],
                "batchCode": r["batchCode"],
                "barcode": r["barcode"],
                "unitsPerBox": r["unitsPerBox"],
                "perBoxSource": r["perBoxSource"],
                "boxes": r["boxes"],
                "total": r["total"],
                "split": [
                    {"line": line_number.get(str(a["invoiceLineId"]), 0), "qty": a["qty"]}
                    for a in (r.get("allocations") or [{"invoiceLineId": r["invoiceLineId"], "qty": r["total"]}])
                ],
                "delivery": batch_name.get(str(r["batchId"]), ""),
                "confirmedBy": r["confirmed"]["name"],
                "confirmedAt": r["confirmed"]["at"],
                "voided": {"by": r["voided"]["name"], "at": r["voided"]["at"], "reason": r["voided"]["reason"]} if r.get("voided") else None,
                "fileId": photo_of(r["photoId"]),
            }
            for r in receipts
        ],
    }
