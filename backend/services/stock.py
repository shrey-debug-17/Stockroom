"""
Stock on hand. Confirmed receipts are what puts units into stock: confirming one adds its units in
the same transaction, and undoing it takes them out again. Goods leave on a challan (challans.py)
or a bill (bills.py), and come back from a trial. Every change is an entry in the stockMoves
ledger, and the balances in products and stock are kept equal to the ledger's sum.
Nothing else writes those three collections.
"""

import time
from urllib.parse import quote

from bson import ObjectId
from pymongo import ReturnDocument

from ..core import Actor, AppError, conflict, iso, not_found, stamp_view
from ..rules.quantity import round_qty
from ..rules.reconcile import codes_of, loose_code, stock_identity, stock_key
from ..rules.supplier import supplier_key
from ..rules.trial import OPEN
from .collate import text_key

SLACK = 1e-6
"""Rounding slack, so 0.1 + 0.2 still counts as 0.3."""

STOCK_VERSION = 3
"""Which rules a team's stock was worked out with. A higher number here brings every team up to date once, see upgrade.py."""

BACK_AGAIN = ("trial_back", "trial_back_undone")
"""The kinds of move that are goods coming back from a trial. A challan's other moves are goods leaving."""


def received_key(r: dict) -> str:
    """The ledger entry that added a receipt's units. `moved` counts how often they went to another product since."""
    return f"receipt:{r['_id']}" + (f":{r['moved']}" if r.get("moved") else "")


def voided_key(r: dict) -> str:
    return f"{received_key(r)}:voided"


def is_receipt_source(source: dict) -> bool:
    return "receiptId" in source


def _product_of(receipt: dict, invoice: dict) -> dict:
    line = next((l for l in invoice["lines"] if l["_id"] == receipt["invoiceLineId"]), None)
    found = stock_identity({"code": receipt["productCode"], "name": receipt["productName"]}, line)
    codes = codes_of(receipt["productCode"], (line or {}).get("productCode", ""), (line or {}).get("description", ""))
    # A product with no code is found on a challan by its name.
    by_name = loose_code(found["name"])
    return {
        "key": stock_key(found["code"], found["name"]) or received_key(receipt),
        "code": found["code"],
        "name": found["name"],
        "codes": codes or ([by_name] if len(by_name) >= 4 else []),
    }


def _source_of(r: dict) -> dict:
    return {"receiptId": r["_id"], "invoiceId": r["invoiceId"], "batchId": r["batchId"], "photoId": r["photoId"]}


def receive(db, session, receipt: dict, invoice: dict, at: dict, backfilled: bool = False) -> None:
    """
    Adds a confirmed receipt's units to stock, not yet put away in a bin. Does nothing if they are
    in already. Call inside db.transaction, with the receipt's own confirmation as `at`.
    """
    team_id = receipt["teamId"]
    source_key = received_key(receipt)
    if db.stock_moves.find_one({"teamId": team_id, "sourceKey": source_key}, {"_id": 1}, session=session):
        return
    product = _product_of(receipt, invoice)
    qty = round_qty(receipt["total"])
    move = {
        "_id": ObjectId(),
        "teamId": team_id,
        "productKey": product["key"],
        "locationId": None,
        "qty": qty,
        "kind": "received",
        "sourceKey": source_key,
        "source": _source_of(receipt),
        "party": invoice["supplier"],
        "at": at,
    }
    if backfilled:
        move["backfilled"] = True
    db.stock_moves.insert_one(move, session=session)
    per_box = receipt["unitsPerBox"] if receipt["unitsPerBox"] > 0 else None
    to_set: dict = {"supplier": invoice["supplier"]}
    on_insert: dict = {"_id": ObjectId(), "code": product["code"], "reserved": 0}
    if product["name"]:
        to_set["name"] = product["name"]
    else:
        on_insert["name"] = ""
    if per_box:
        to_set["unitsPerBox"] = per_box
    else:
        on_insert["unitsPerBox"] = 1
    db.products.update_one(
        {"teamId": team_id, "key": product["key"]},
        {
            "$inc": {"onHand": qty},
            "$set": to_set,
            "$setOnInsert": on_insert,
            "$addToSet": {"codes": {"$each": product["codes"]}, "supplierKeys": supplier_key(invoice["supplier"])},
            "$min": {"firstReceivedAt": at["at"]},
            "$max": {"lastReceivedAt": at["at"]},
        },
        upsert=True,
        session=session,
    )
    db.stock.update_one(
        {"teamId": team_id, "productKey": product["key"], "locationId": None},
        {"$inc": {"onHand": qty}, "$min": {"firstReceivedAt": at["at"]}, "$setOnInsert": {"_id": ObjectId()}},
        upsert=True,
        session=session,
    )


def unreceive(db, session, receipt: dict, invoice: dict, at: dict, reason: str) -> None:
    """
    Takes an undone receipt's units back out of stock. Refused when they are no longer all there.
    Call inside db.transaction, with the undoing as `at`.
    """
    team_id = receipt["teamId"]
    # A receipt confirmed before stock was kept goes in first, so taking it out balances.
    receive(db, session, receipt, invoice, receipt["confirmed"], True)
    if db.stock_moves.find_one({"teamId": team_id, "sourceKey": voided_key(receipt)}, {"_id": 1}, session=session):
        return
    inbound = db.stock_moves.find_one({"teamId": team_id, "sourceKey": received_key(receipt)}, session=session)
    if not inbound:
        raise RuntimeError(f"Stock entry for receipt {receipt['_id']} is missing.")
    qty = inbound["qty"]

    product = db.products.find_one_and_update(
        {"teamId": team_id, "key": inbound["productKey"], "$expr": {"$gte": [{"$subtract": ["$onHand", "$reserved"]}, qty - SLACK]}},
        {"$inc": {"onHand": -qty}},
        session=session,
        return_document=ReturnDocument.BEFORE,
    )
    if not product:
        current = db.products.find_one({"teamId": team_id, "key": inbound["productKey"]}, session=session)
        free = round_qty(current["onHand"] - current["reserved"]) if current else 0
        raise conflict(f"This receipt added {_n(qty)} units, but only {_n(free)} of them are still free in stock. Undo what used them first, then undo this receipt.")
    place = db.stock.update_one(
        {"teamId": team_id, "productKey": inbound["productKey"], "locationId": inbound["locationId"], "onHand": {"$gte": qty - SLACK}},
        {"$inc": {"onHand": -qty}},
        session=session,
    )
    if place.matched_count == 0:
        raise conflict("Some of these units were moved after they were received. Move them back, then undo the receipt.")
    move = {
        "_id": ObjectId(),
        "teamId": team_id,
        "productKey": inbound["productKey"],
        "locationId": inbound["locationId"],
        "qty": -qty,
        "kind": "receipt_voided",
        "sourceKey": voided_key(receipt),
        "source": _source_of(receipt),
        "party": invoice["supplier"],
        "at": at,
        "reason": reason,
    }
    if inbound.get("backfilled"):
        move["backfilled"] = True
    db.stock_moves.insert_one(move, session=session)


def follow_invoice(db, session, invoice: dict, at: dict) -> None:
    """
    After an invoice is corrected and confirmed again: units already received move to the product
    its line now names, and the supplier's corrected name is taken over. Without this, a wrong
    code would keep its units for good, and a challan with the right code would find none.
    Call inside db.transaction, with who confirmed it as `at`.
    """
    team_id = invoice["teamId"]
    renamed: set[str] = set()
    left: set[str] = set()
    for receipt in list(db.receipts.find({"teamId": team_id, "invoiceId": invoice["_id"], "status": "confirmed"}, session=session)):
        inbound = db.stock_moves.find_one({"teamId": team_id, "sourceKey": received_key(receipt)}, {"productKey": 1, "party": 1}, session=session)
        if not inbound:
            continue  # confirmed before stock was kept: it's added under the right product later
        product = _product_of(receipt, invoice)
        if inbound["productKey"] == product["key"]:
            change: dict = {"$addToSet": {"codes": {"$each": product["codes"]}}}
            db.products.update_one({"teamId": team_id, "key": product["key"]}, change, session=session)
            # The name shown is the one from the last receipt.
            if product["name"]:
                db.products.update_one({"teamId": team_id, "key": product["key"], "lastReceivedAt": receipt["confirmed"]["at"]}, {"$set": {"name": product["name"]}}, session=session)
            if inbound["party"] != invoice["supplier"]:
                renamed.add(product["key"])
            continue
        try:
            unreceive(db, session, receipt, invoice, at, "The product was corrected on the invoice.")
        except AppError as error:
            was = db.products.find_one({"teamId": team_id, "key": inbound["productKey"]}, {"code": 1, "name": 1}, session=session) or {}
            raise conflict(
                f"Some units received as {was.get('code') or was.get('name') or 'the old product'} have already gone out under that code, so the line can't be changed to another product. "
                "Undo that dispatch first, or change the line back."
            ) from error
        receipt["moved"] = receipt.get("moved", 0) + 1
        db.receipts.update_one({"_id": receipt["_id"]}, {"$set": {"moved": receipt["moved"]}}, session=session)
        receive(db, session, receipt, invoice, receipt["confirmed"])
        left.add(inbound["productKey"])
        renamed.add(product["key"])
    if renamed:
        db.stock_moves.update_many({"teamId": team_id, "source.invoiceId": invoice["_id"]}, {"$set": {"party": invoice["supplier"]}}, session=session)
    for key in renamed | left:
        moves = list(db.stock_moves.find({"teamId": team_id, "productKey": key, "kind": {"$in": ["received", "receipt_voided"]}}, {"party": 1, "kind": 1}, session=session).sort("at.at", 1))
        parties = [m["party"] for m in moves if m["kind"] == "received"]
        update: dict = {"supplier": parties[-1], "supplierKeys": list(dict.fromkeys(map(supplier_key, parties)))}
        if key in left and 2 * len(parties) == len(moves):
            # Nothing is received under the old code any more, so a challan shouldn't be matched to it.
            update["codes"] = [key.removeprefix("code:")] if key.startswith("code:") else []
        db.products.update_one({"teamId": team_id, "key": key}, {"$set": update}, session=session)


def _n(value: float) -> str:
    """A number as JavaScript prints it in a message: 5, not 5.0."""
    value = round_qty(value)
    return str(int(value)) if float(value).is_integer() else str(value)


def _unsynced(db, query: dict) -> list[dict]:
    """
    Receipts that stock doesn't reflect yet: confirmed ones not added, and undone ones not taken
    out. Normally none, except receipts confirmed before stock was kept.
    """
    keys = {m["sourceKey"] for m in db.stock_moves.find({**query, "kind": {"$in": ["received", "receipt_voided"]}}, {"_id": 0, "sourceKey": 1})}
    # Only what the check needs is fetched for every receipt; the few that are missing are then read whole.
    missing = [
        r["_id"]
        for r in db.receipts.find(query, {"status": 1, "moved": 1})
        if (received_key(r) not in keys if r["status"] == "confirmed" else received_key(r) in keys and voided_key(r) not in keys)
    ]
    return list(db.receipts.find({"_id": {"$in": missing}}).sort("confirmed.at", 1)) if missing else []


def add_earlier_receipts(db, team_id: ObjectId | None = None) -> dict:
    """
    Brings stock up to date with every receipt, for one team or all of them. Safe to run any number
    of times, and at the same moment as receiving: each receipt is counted once.
    """
    missing = _unsynced(db, {"teamId": team_id} if team_id else {})
    ids = list(dict.fromkeys(r["invoiceId"] for r in missing))
    invoices = {str(i["_id"]): i for i in db.invoices.find({"_id": {"$in": ids}}, {"supplier": 1, "lines": 1})}
    added = removed = 0
    for r in missing:
        invoice = invoices.get(str(r["invoiceId"]))
        if not invoice:
            continue

        def work(session, r=r, invoice=invoice):
            # Read again inside: the receipt may have been undone since the list was made.
            current = db.receipts.find_one({"_id": r["_id"]}, session=session)
            if not current:
                return None
            if current["status"] == "confirmed":
                receive(db, session, current, invoice, current["confirmed"], True)
                return "added"
            if current.get("voided") and db.stock_moves.find_one({"teamId": current["teamId"], "sourceKey": received_key(current)}, session=session):
                unreceive(db, session, current, invoice, current["voided"], current["voided"]["reason"])
                return "removed"
            return None

        done = db.transaction(work)
        added += done == "added"
        removed += done == "removed"
    return {"added": added, "removed": removed}


# ------------------------------------------------------------------- views


def _on_trial_by_product(db, team_id: ObjectId) -> dict[str, float]:
    """Units out with customers on trial, by product. They have left stock and are not counted in it."""
    rows = db.challans.aggregate(
        [
            {"$match": {"teamId": team_id, "trial.state": {"$in": list(OPEN)}}},
            {"$unwind": "$lines"},
            {"$match": {"lines.out": {"$gt": 0}, "lines.productKey": {"$ne": None}}},
            {"$group": {"_id": "$lines.productKey", "qty": {"$sum": "$lines.out"}}},
        ]
    )
    return {r["_id"]: round_qty(r["qty"]) for r in rows}


def logos_for(db, team_id: ObjectId, names: list[str]) -> dict[str, str]:
    """Logo addresses for supplier names, by supplier key; suppliers without a logo are left out."""
    keys = list(dict.fromkeys(supplier_key(n) for n in names if n))
    if not keys:
        return {}
    found = db.suppliers.find({"teamId": team_id, "key": {"$in": keys}, "logo": {"$ne": None}}, {"key": 1, "logo.at": 1})
    return {s["key"]: f"/api/suppliers/{quote(s['key'], safe='')}/logo?v={int(s['logo']['at'].timestamp() * 1000)}" for s in found}


def list_stock(db, actor: Actor) -> dict:
    fields = dict.fromkeys(("key", "code", "name", "onHand", "reserved", "supplier", "supplierKeys", "unitsPerBox", "lastReceivedAt"), 1)
    products = list(db.products.find({"teamId": actor.team_id}, fields))
    trial = _on_trial_by_product(db, actor.team_id)
    logos = logos_for(db, actor.team_id, [p["supplier"] for p in products])
    rows = []
    for p in products:
        key = supplier_key(p["supplier"])
        rows.append(
            {
                "key": p["key"],
                "code": p["code"],
                "name": p["name"],
                "onHand": round_qty(p["onHand"]),
                "reserved": round_qty(p["reserved"]),
                "available": round_qty(p["onHand"] - p["reserved"]),
                "onTrial": trial.get(p["key"], 0),
                "supplier": p["supplier"],
                "supplierKey": key,
                "otherSuppliers": max(0, len(p["supplierKeys"]) - 1),
                "logo": logos.get(key),
                "unitsPerBox": p["unitsPerBox"],
                "lastReceivedAt": iso(p["lastReceivedAt"]),
            }
        )

    # Below zero first (something to look into), then by supplier and code; none left go last.
    def rank(n: float) -> int:
        return 0 if n < 0 else 1 if n > 0 else 2

    rows.sort(key=lambda r: (rank(r["onHand"]), text_key(r["supplier"]), text_key(r["code"] or r["name"])))
    return {"products": rows, "units": round_qty(sum(r["onHand"] for r in rows))}


def product_stock(db, actor: Actor, key: str) -> dict:
    product = db.products.find_one({"teamId": actor.team_id, "key": key})
    if not product:
        raise not_found("This product isn't in stock. It may have been received under another code.")
    moves = list(db.stock_moves.find({"teamId": actor.team_id, "productKey": key}).sort([("at.at", -1), ("_id", -1)]).limit(300))
    out_now = {"teamId": actor.team_id, "trial.state": {"$in": list(OPEN)}, "lines": {"$elemMatch": {"productKey": key, "out": {"$gt": 0}}}}
    trials = list(db.challans.find(out_now).sort([("trial.since", 1), ("_id", 1)]).limit(100))

    def receipt(m: dict) -> dict | None:
        return m["source"] if is_receipt_source(m["source"]) else None

    def challan(m: dict) -> dict | None:
        return m["source"] if "challanId" in m["source"] else None

    def bill(m: dict) -> dict | None:
        return m["source"] if "billId" in m["source"] else None

    def ids(pick) -> list[ObjectId]:
        return list(dict.fromkeys(v for v in (pick(m) for m in moves) if v))

    invoice_number = {
        str(i["_id"]): i["invoiceNumber"]
        for i in db.invoices.find({"teamId": actor.team_id, "status": {"$ne": "discarded"}, "_id": {"$in": ids(lambda m: (receipt(m) or {}).get("invoiceId"))}}, {"invoiceNumber": 1})
    }
    batch_name = {
        str(b["_id"]): b["name"] for b in db.batches.find({"teamId": actor.team_id, "_id": {"$in": ids(lambda m: (receipt(m) or {}).get("batchId"))}}, {"name": 1})
    }
    challan_number = {
        str(c["_id"]): c["number"] for c in db.challans.find({"teamId": actor.team_id, "_id": {"$in": ids(lambda m: (challan(m) or {}).get("challanId"))}}, {"number": 1})
    }
    bill_number = {
        str(b["_id"]): b["number"] for b in db.bills.find({"teamId": actor.team_id, "_id": {"$in": ids(lambda m: (bill(m) or {}).get("billId"))}}, {"number": 1})
    }
    skey = supplier_key(product["supplier"])

    def move_view(m: dict) -> dict:
        r, c, b = receipt(m), challan(m), bill(m)
        return {
            "id": str(m["_id"]),
            "kind": m["kind"],
            "qty": round_qty(m["qty"]),
            "at": stamp_view(m["at"]),
            "day": m.get("day"),
            "reason": m.get("reason", ""),
            "party": m["party"],
            "backfilled": m.get("backfilled") is True,
            "invoice": {"id": str(r["invoiceId"]) if str(r["invoiceId"]) in invoice_number else "", "number": invoice_number.get(str(r["invoiceId"]), "")} if r else None,
            "batch": {"id": str(r["batchId"]), "name": batch_name.get(str(r["batchId"]), "")} if r else None,
            # A removed challan has no page to open any more, and keeps its number here.
            "challan": {"id": str(c["challanId"]) if str(c["challanId"]) in challan_number else "", "number": challan_number.get(str(c["challanId"])) or c.get("number", "")} if c else None,
            "bill": {"id": str(b["billId"]) if str(b["billId"]) in bill_number else "", "number": bill_number.get(str(b["billId"]), "")} if b else None,
        }

    return {
        "key": product["key"],
        "code": product["code"],
        "name": product["name"],
        "codes": product["codes"],
        "onHand": round_qty(product["onHand"]),
        "reserved": round_qty(product["reserved"]),
        "available": round_qty(product["onHand"] - product["reserved"]),
        "unitsPerBox": product["unitsPerBox"],
        "supplier": product["supplier"],
        "supplierKey": skey,
        "logo": logos_for(db, actor.team_id, [product["supplier"]]).get(skey),
        "suppliers": len(product["supplierKeys"]),
        "firstReceivedAt": iso(product["firstReceivedAt"]),
        # Out on trial with these customers: they have left the stock above, and are ours until they're sold.
        "trials": [
            {
                "id": str(c["_id"]),
                "number": c["number"],
                "date": c["date"],
                "company": c["company"],
                "status": c["status"],
                "state": c["trial"]["state"],
                "since": c["trial"]["since"],
                "qty": round_qty(sum(l["out"] for l in c["lines"] if l.get("productKey") == key)),
            }
            for c in trials
        ],
        "moves": [move_view(m) for m in moves],
    }


def check_stock(db, actor: Actor) -> dict:
    """
    Checks that stock can be trusted: each product's and each place's units equal what the ledger
    adds up to, and every receipt is reflected exactly once.
    """
    team_id = actor.team_id
    by_product = list(db.stock_moves.aggregate([{"$match": {"teamId": team_id}}, {"$group": {"_id": "$productKey", "qty": {"$sum": "$qty"}}}]))
    by_place = list(
        db.stock_moves.aggregate([{"$match": {"teamId": team_id}}, {"$group": {"_id": {"p": "$productKey", "l": "$locationId"}, "qty": {"$sum": "$qty"}}}])
    )
    products = list(db.products.find({"teamId": team_id}, {"key": 1, "code": 1, "name": 1, "onHand": 1}))
    places = list(db.stock.find({"teamId": team_id}, {"productKey": 1, "locationId": 1, "onHand": 1}))
    missing = _unsynced(db, {"teamId": team_id})
    confirmed = db.receipts.count_documents({"teamId": team_id, "status": "confirmed"})
    problems: list[str] = []
    ledger = {g["_id"]: g["qty"] for g in by_product}
    name = {p["key"]: p["code"] or p["name"] for p in products}
    for p in products:
        total = ledger.get(p["key"], 0)
        if abs(p["onHand"] - total) > SLACK:
            problems.append(f"{p['code'] or p['name']} shows {_n(p['onHand'])} units, but its history adds up to {_n(total)}.")
        ledger.pop(p["key"], None)
    for key in ledger:
        problems.append(f"{key.split(':', 1)[1] if ':' in key and key.split(':', 1)[0].replace('_', '').isalnum() else key} has stock history but no stock record.")
    place_sum = {f"{g['_id']['p']}|{g['_id'].get('l') or ''}": g["qty"] for g in by_place}
    for s in places:
        total = place_sum.get(f"{s['productKey']}|{s.get('locationId') or ''}", 0)
        if abs(s["onHand"] - total) > SLACK:
            problems.append(
                f"{name.get(s['productKey'], s['productKey'])} shows {_n(s['onHand'])} units in one place, but its history there adds up to {_n(total)}."
            )
    not_added = sum(1 for r in missing if r["status"] == "confirmed")
    not_removed = len(missing) - not_added
    if not_added:
        problems.append(f"{not_added} confirmed {'receipt isn' + chr(39) + 't' if not_added == 1 else 'receipts aren' + chr(39) + 't'} in stock yet.")
    if not_removed:
        problems.append(f"{not_removed} undone {'receipt is' if not_removed == 1 else 'receipts are'} still counted in stock.")
    return {"ok": not problems, "problems": problems, "receipts": confirmed, "products": len(products), "unsynced": len(missing)}


_checked: dict[ObjectId, tuple] = {}
CHECK_AGAIN = 600


def checked_stock(db, actor: Actor) -> dict:
    """
    The check above for the stock screen, which is opened all day. It reads the whole ledger, so a
    good result is kept until the ledger, a receipt or a total changes, or for ten minutes.
    """
    mine = {"teamId": actor.team_id}
    last = db.stock_moves.find_one(mine, {"_id": 1}, sort=[("_id", -1)])
    add_up = [{"$match": mine}, {"$group": {"_id": None, "units": {"$sum": "$onHand"}, "count": {"$sum": 1}}}]
    totals = [next(iter(c.aggregate(add_up)), None) for c in (db.products, db.stock)]
    now = (last and last["_id"], db.receipts.count_documents({**mine, "status": "confirmed"}), totals)
    kept = _checked.get(actor.team_id)
    if kept and kept[0] == now and time.monotonic() - kept[1] < CHECK_AGAIN:
        return kept[2]
    result = check_stock(db, actor)
    if result["ok"]:
        _checked[actor.team_id] = (now, time.monotonic(), result)
    else:
        _checked.pop(actor.team_id, None)
    return result


def fix_stock(db, actor: Actor) -> dict:
    """For the owner: adds receipts that stock doesn't reflect yet."""
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can update stock from receipts.")
    return add_earlier_receipts(db, actor.team_id)
