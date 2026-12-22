"""Receiving: batches of photographed labels, checked and confirmed against invoice lines."""

from bson import ObjectId
from pymongo import ReturnDocument

from ..core import Actor, conflict, invalid, iso, not_found, now, stamp, stamp_view
from ..db import is_duplicate_key
from ..rules.label_parser import parse_label
from ..rules.quantity import UNIT, quantity_from_label, round_qty
from ..rules.reconcile import allocate, group_lines, invoice_spelling, line_for_label, product_key
from . import stock
from .invoices import find_invoice, line_views, received_by_line

# ------------------------------------------------------------------ sample

SAMPLE_KEY = "sample-cstc-e80ln"


def ensure_sample(db, team_id: ObjectId) -> None:
    """Adds the built-in example once per team. It is never linked, so it never touches a balance."""
    created_at = now()
    sample = {
        "batchId": ObjectId(),
        "fileId": None,
        "sha256": None,
        "state": "read",
        "labelText": "",
        "invoiceLineId": None,
        "created": None,
        "createdAt": created_at,
        "productCode": "CSTC-E80LN",
        "productName": "CURRENT TRANSFORMER (CT)",
        "manufacturer": "Autonics",
        "batchCode": "",
        "barcode": "",
        **quantity_from_label({"quantity": 10, "unit": "EA"}),
        "unit": "EA",
    }
    key = {"teamId": team_id, "seedKey": SAMPLE_KEY}
    try:
        db.photos.update_one(key, {"$setOnInsert": sample}, upsert=True)
    except Exception as error:
        if not is_duplicate_key(error):
            raise  # another sign-in added it at the same moment
    photo = db.photos.find_one(key)
    if not photo:
        return
    db.batches.update_one(
        {"_id": photo["batchId"]},
        {"$setOnInsert": {"teamId": team_id, "name": "Sample label", "invoiceId": None, "sample": True, "created": None, "createdAt": created_at}},
        upsert=True,
    )


# ----------------------------------------------------------------- batches


def _find_batch(db, actor: Actor, id: ObjectId) -> dict:
    batch = db.batches.find_one({"_id": id, "teamId": actor.team_id})
    if not batch:
        raise not_found("This receiving batch doesn't exist or belongs to another team.")
    return batch


def _linked_invoice(db, actor: Actor, batch: dict) -> dict | None:
    """The invoice a delivery is linked to, or None when it isn't linked or that invoice was deleted."""
    if not batch.get("invoiceId"):
        return None
    return db.invoices.find_one({"_id": batch["invoiceId"], "teamId": actor.team_id, "status": {"$ne": "discarded"}})


def _hold_invoice(db, session, actor: Actor, id: ObjectId, at: dict) -> None:
    """
    Marks the invoice inside a transaction that relies on it, so deleting it at the same moment
    can't slip past: one of the two starts again and sees the other.
    """
    held = db.invoices.update_one({"_id": id, "teamId": actor.team_id, "status": {"$ne": "discarded"}}, {"$set": {"usedAt": at["at"]}}, session=session)
    if held.matched_count == 0:
        raise not_found("This invoice doesn't exist or belongs to another team.")


def _invoice_ref(i: dict) -> dict:
    return {"id": str(i["_id"]), "supplier": i["supplier"], "invoiceNumber": i["invoiceNumber"], "status": i["status"]}


def list_batches(db, actor: Actor, invoice_id: ObjectId | None) -> list[dict]:
    query: dict = {"teamId": actor.team_id}
    if invoice_id:
        query["invoiceId"] = invoice_id
    batches = list(db.batches.find(query).sort("createdAt", -1).limit(200))
    ids = [b["_id"] for b in batches]
    linked = [b["invoiceId"] for b in batches if b.get("invoiceId")]

    def count(rows) -> dict[str, int]:
        return {str(r["_id"]): r["n"] for r in rows}

    invoices = list(db.invoices.find({"teamId": actor.team_id, "_id": {"$in": linked}}, {"supplier": 1, "invoiceNumber": 1, "status": 1}))
    photos = count(
        db.photos.aggregate(
            [{"$match": {"teamId": actor.team_id, "batchId": {"$in": ids}, "state": {"$ne": "discarded"}}}, {"$group": {"_id": "$batchId", "n": {"$sum": 1}}}]
        )
    )
    receipts = count(
        db.receipts.aggregate(
            [{"$match": {"teamId": actor.team_id, "batchId": {"$in": ids}, "status": "confirmed"}}, {"$group": {"_id": "$batchId", "n": {"$sum": 1}}}]
        )
    )
    by_id = {str(i["_id"]): i for i in invoices}
    out = []
    for b in batches:
        id = str(b["_id"])
        invoice = by_id.get(str(b["invoiceId"])) if b.get("invoiceId") else None
        confirmed = receipts.get(id, 0)
        out.append(
            {
                "id": id,
                "name": b["name"],
                "sample": b["sample"],
                "createdAt": iso(b["createdAt"]),
                "invoice": _invoice_ref(invoice) if invoice else None,
                "items": photos.get(id, 0),
                "confirmed": confirmed,
                "toReview": max(photos.get(id, 0) - confirmed, 0),
            }
        )
    return out


def create_batch(db, actor: Actor, name: str, invoice_id: ObjectId | None) -> str:
    created = stamp(actor)
    _id = ObjectId()

    def work(session) -> None:
        if invoice_id:
            _hold_invoice(db, session, actor, invoice_id, created)
        db.batches.insert_one(
            {"_id": _id, "teamId": actor.team_id, "name": name, "invoiceId": invoice_id, "sample": False, "created": created, "createdAt": created["at"]}, session=session
        )

    db.transaction(work)
    return str(_id)


def link_batch(db, actor: Actor, batch_id: ObjectId, invoice_id: ObjectId | None) -> None:
    batch = _find_batch(db, actor, batch_id)
    if batch["sample"]:
        raise conflict("The sample label stays unlinked so it can't affect a real invoice.")
    if batch.get("invoiceId") == invoice_id:
        return
    at = stamp(actor)

    # The delivery is changed first and its receipts looked at after. Confirming a receipt marks the
    # delivery too, so an item can't be counted against the old invoice while the link moves.
    def work(session) -> None:
        if invoice_id:
            _hold_invoice(db, session, actor, invoice_id, at)
        db.batches.update_one({"_id": batch_id, "teamId": actor.team_id}, {"$set": {"invoiceId": invoice_id}}, session=session)
        if db.receipts.find_one({"teamId": actor.team_id, "batchId": batch_id, "status": "confirmed"}, session=session):
            raise conflict("Items in this delivery are already confirmed against its invoice. Undo those receipts before changing the link.")
        # Lines belong to one invoice, so old choices are cleared before the link moves.
        db.photos.update_many({"teamId": actor.team_id, "batchId": batch_id}, {"$set": {"invoiceLineId": None}}, session=session)

    db.transaction(work)


LABEL_FIELDS = ("productCode", "productName", "manufacturer", "batchCode", "barcode", "unitsPerBox", "perBoxSource", "boxes", "total", "unit")


def _label_fields(d: dict) -> dict:
    return {k: d[k] for k in LABEL_FIELDS}


def get_batch(db, actor: Actor, id: ObjectId) -> dict:
    batch = _find_batch(db, actor, id)
    invoice = _linked_invoice(db, actor, batch)
    photos = list(db.photos.find({"teamId": actor.team_id, "batchId": id, "state": {"$ne": "discarded"}}).sort("createdAt", 1))
    receipts = list(db.receipts.find({"teamId": actor.team_id, "batchId": id}).sort("confirmed.at", 1))
    copies = _copies_of(db, actor, photos)
    received = received_by_line(db, actor, [invoice["_id"]]) if invoice else {}
    file_ids = [p["fileId"] for p in photos if p.get("fileId")]
    removed = {str(f["_id"]) for f in db.files.find({"teamId": actor.team_id, "_id": {"$in": file_ids}, "removedAt": {"$exists": True}}, {"_id": 1})}
    lines = line_views(invoice, received) if invoice else []
    groups = group_lines(lines)
    items = []
    for p in photos:
        own = [r for r in receipts if r["photoId"] == p["_id"]]
        active = next((r for r in own if r["status"] == "confirmed"), None)
        line_id = (active or {}).get("invoiceLineId") or p.get("invoiceLineId")
        items.append(
            {
                "id": str(p["_id"]),
                "fileId": str(p["fileId"]) if p.get("fileId") else None,
                # The photo's contents were deleted to save space; its reading and counts remain.
                "photoRemoved": p.get("fileId") is not None and str(p["fileId"]) in removed,
                "state": p["state"],
                "sample": "seedKey" in p,
                "boxesSeen": p.get("boxesSeen"),
                "duplicate": copies(p),
                # A confirmed item shows exactly what was confirmed.
                **_label_fields(active or p),
                "invoiceLineId": str(line_id) if line_id else None,
                # The code as the phone read it, when the invoice's spelling replaced it.
                "readAs": p["readCode"] if p["state"] == "read" and p.get("readCode") else None,
                # The invoice product this label belongs to, chosen for the receiver when only one fits.
                "suggestedLineId": line_for_label(groups, p["productCode"], p["labelText"]) if not active and not p.get("invoiceLineId") and groups else None,
                "receipt": receipt_view(active) if active else None,
                "voided": [receipt_view(r) for r in own if r["status"] == "voided"],
            }
        )
    created = batch.get("created")
    return {
        "id": str(batch["_id"]),
        "name": batch["name"],
        "sample": batch["sample"],
        "createdAt": iso(batch["createdAt"]),
        "createdBy": created["name"] if created else None,
        "invoice": {**_invoice_ref(invoice), "lines": lines} if invoice else None,
        "items": items,
    }


def receipt_view(r: dict) -> dict:
    voided = r.get("voided")
    return {
        "id": str(r["_id"]),
        "status": r["status"],
        "total": r["total"],
        "unit": r["unit"],
        "invoiceLineId": str(r["invoiceLineId"]),
        "allocations": [{"invoiceLineId": str(a["invoiceLineId"]), "qty": a["qty"]} for a in (r.get("allocations") or [{"invoiceLineId": r["invoiceLineId"], "qty": r["total"]}])],
        "confirmed": stamp_view(r["confirmed"]),
        "voided": {**stamp_view(voided), "reason": voided["reason"]} if voided else None,
    }


# ------------------------------------------------------------------ photos


def _find_photo(db, actor: Actor, id: ObjectId) -> dict:
    photo = db.photos.find_one({"_id": id, "teamId": actor.team_id, "state": {"$ne": "discarded"}})
    if not photo:
        raise not_found("This item doesn't exist or belongs to another team.")
    if photo.get("seedKey"):
        raise conflict("This is the built-in sample. It can't be changed or received.")
    return photo


def _active_receipt(db, actor: Actor, photo_id: ObjectId) -> dict | None:
    return db.receipts.find_one({"teamId": actor.team_id, "photoId": photo_id, "status": "confirmed"})


def _copies_of(db, actor: Actor, photos: list[dict]):
    """Other items that use byte-for-byte the same photo, anywhere in the team, and whether one was counted."""
    prints = list(dict.fromkeys(p["sha256"] for p in photos if p.get("sha256")))
    same = list(db.photos.find({"teamId": actor.team_id, "sha256": {"$in": prints}, "state": {"$ne": "discarded"}}, {"sha256": 1}))
    counted = {str(i) for i in db.receipts.distinct("photoId", {"teamId": actor.team_id, "photoId": {"$in": [p["_id"] for p in same]}, "status": "confirmed"})}

    def copies(photo: dict) -> dict | None:
        others = [o for o in same if o.get("sha256") == photo.get("sha256") and o["_id"] != photo["_id"]]
        return {"countedAlready": any(str(o["_id"]) in counted for o in others)} if others else None

    return copies


def add_photo(db, actor: Actor, batch_id: ObjectId, file_id: ObjectId | None) -> str:
    """Adds a photographed item, or an item typed in by hand when file_id is None."""
    batch = _find_batch(db, actor, batch_id)
    if batch["sample"]:
        raise conflict("Start a new batch for real deliveries. This one only holds the sample.")
    file = db.files.find_one({"_id": file_id, "teamId": actor.team_id, "removedAt": {"$exists": False}}) if file_id else None
    if file_id and not file:
        raise not_found("The uploaded photo wasn't found. Add it again.")
    if file and not file["mime"].startswith("image/"):
        raise invalid("Product photos must be images, not PDFs.")
    created = stamp(actor)
    _id = ObjectId()
    db.photos.insert_one(
        {
            "_id": _id,
            "teamId": actor.team_id,
            "batchId": batch_id,
            "fileId": file["_id"] if file else None,
            "sha256": file["sha256"] if file else None,
            "state": "unread" if file else "edited",
            "labelText": "",
            "invoiceLineId": None,
            "created": created,
            "createdAt": created["at"],
            "productCode": "",
            "productName": "",
            "manufacturer": "",
            "batchCode": "",
            "barcode": "",
            **quantity_from_label(None),
            "unit": UNIT,
        }
    )
    return str(_id)


def apply_label_reading(db, actor: Actor, id: ObjectId, text: str, barcode: str, seen: dict | None) -> None:
    """Stores an OCR and barcode reading. It never overwrites something a person edited."""
    photo = _find_photo(db, actor, id)
    found = parse_label(text)
    product_code = _spelled_as_invoiced(db, actor, photo["batchId"], found["productCode"], text)
    db.photos.update_one(
        {"_id": photo["_id"], "teamId": actor.team_id, "state": {"$in": ["unread", "read"]}},
        {
            "$set": {
                "productCode": product_code,
                "readCode": "" if product_code == found["productCode"] else found["productCode"],
                "productName": found["productName"],
                "manufacturer": found["manufacturer"],
                "batchCode": found["batchCode"],
                "barcode": barcode,
                **quantity_from_label(found["printed"], seen["count"] if seen else photo["boxes"]),
                "unit": UNIT,
                "boxesSeen": seen,
                "labelText": text[:5000],
                "state": "read",
            }
        },
    )


def _spelled_as_invoiced(db, actor: Actor, batch_id: ObjectId, code: str, text: str) -> str:
    """
    A phone often misreads look-alike characters on a label (O for 0, B for 8). When the label
    belongs to one product on the batch's invoice and its code matches that product's that way,
    the invoice's spelling is kept, since the invoice is typed.
    """
    if not code:
        return code
    invoice = _linked_invoice(db, actor, _find_batch(db, actor, batch_id))
    if not invoice:
        return code
    lines = [{"id": str(l["_id"]), "productCode": l["productCode"], "description": l["description"]} for l in invoice["lines"]]
    line_id = line_for_label(lines, code, text)
    line = next((l for l in lines if l["id"] == line_id), None)
    return (invoice_spelling(line, code) if line else None) or code


def _marked(data: dict, photo: dict) -> dict:
    """A person's marks replace what was found, drawn on the photo as it was taken."""
    if not data.get("marks"):
        return {}
    out = {"boxesSeen": {"count": len(data["marks"]), "by": "marked", "spots": [{k: m[k] for k in ("x", "y", "w", "h")} for m in data["marks"]], "turns": 0}}
    seen = photo.get("boxesSeen")
    # The first correction keeps what the app had found, so the app and a trained model can be compared.
    if (seen or {}).get("by") != "marked":
        out["autoSeen"] = {"count": (seen or {}).get("count", 0), "by": (seen or {}).get("by", "none")}
    return out


def _clean_fields(data: dict) -> dict:
    fields = _label_fields({**data, "unit": UNIT})
    fields["unitsPerBox"] = round_qty(data["unitsPerBox"])
    fields["total"] = round_qty(data["total"])
    return fields


def save_item(db, actor: Actor, data: dict) -> None:
    """Saves edits without counting anything."""
    photo = _find_photo(db, actor, data["photoId"])
    if _active_receipt(db, actor, photo["_id"]):
        raise conflict("This item is already confirmed. Undo the receipt before changing it.")
    if data.get("invoiceLineId"):
        _find_line(db, actor, photo, data["invoiceLineId"])
    db.photos.update_one(
        {"_id": photo["_id"], "teamId": actor.team_id, "state": {"$ne": "discarded"}},
        {"$set": {**_clean_fields(data), **_marked(data, photo), "invoiceLineId": data.get("invoiceLineId"), "state": "edited"}},
    )


def _find_line(db, actor: Actor, photo: dict, line_id: ObjectId) -> tuple[dict, dict]:
    invoice = _linked_invoice(db, actor, _find_batch(db, actor, photo["batchId"]))
    if not invoice:
        raise invalid("Link this delivery to an invoice first.")
    line = next((l for l in invoice["lines"] if l["_id"] == line_id), None)
    if not line:
        raise invalid("That line isn't on this delivery's invoice. Choose the line again.")
    return invoice, line


def discard_item(db, actor: Actor, id: ObjectId) -> None:
    photo = _find_photo(db, actor, id)

    # Removed first and then checked: a receipt confirmed at the same moment changes the item too,
    # so units can't end up counted for an item nobody can see or undo.
    def work(session) -> None:
        db.photos.update_one({"_id": photo["_id"], "teamId": actor.team_id}, {"$set": {"state": "discarded"}}, session=session)
        if db.receipts.find_one({"teamId": actor.team_id, "photoId": photo["_id"], "status": "confirmed"}, session=session):
            raise conflict("This item is confirmed. Undo the receipt before removing it.")

    db.transaction(work)


# ---------------------------------------------------------------- receipts


def confirm_receipt(db, actor: Actor, data: dict, accept_duplicate: bool) -> dict:
    """
    Counts an item against one exact invoice line. Sending it again, or twice at once, returns the
    receipt that already exists: a unique index allows one active receipt per item.
    """
    photo = _find_photo(db, actor, data["photoId"])
    existing = _active_receipt(db, actor, photo["_id"])
    if existing:
        return {"alreadyConfirmed": True, "receipt": receipt_view(existing)}

    if not data.get("invoiceLineId"):
        raise invalid("Choose the invoice line this item belongs to.")
    invoice, line = _find_line(db, actor, photo, data["invoiceLineId"])
    if invoice["status"] != "confirmed":
        raise conflict("The invoice hasn't been confirmed yet. Review and confirm it first, then receive against it.")
    fields = _clean_fields(data)
    if fields["total"] <= 0:
        raise invalid("The total must be above zero.")
    if line["unit"] != UNIT:
        raise conflict(f"This invoice line was saved in {line['unit']}. Reopen the invoice and enter its quantity in units first.")
    if not accept_duplicate and (_copies_of(db, actor, [photo])(photo) or {}).get("countedAlready"):
        raise conflict("This exact photo has already been counted. Tick the box to count it again only if it's a separate delivery.")

    at = stamp(actor)

    # The receipt and the units it adds to stock land together, or not at all. The invoice, the
    # delivery and the item are all marked, so any of them changing at the same moment makes this
    # start again and see the change, and two receipts never fill the same line's last units.
    def work(session) -> dict:
        fresh = db.invoices.find_one_and_update(
            {"_id": invoice["_id"], "teamId": actor.team_id, "status": "confirmed", "lines._id": line["_id"]},
            {"$set": {"usedAt": at["at"]}},
            session=session,
            return_document=ReturnDocument.AFTER,
        )
        linked = db.batches.update_one({"_id": photo["batchId"], "teamId": actor.team_id, "invoiceId": invoice["_id"]}, {"$set": {"countedAt": at["at"]}}, session=session)
        if not fresh or linked.matched_count == 0:
            raise conflict("The invoice for this delivery was changed a moment ago. Reload the page and check it again.")

        # The quantity is shared over every line of this product on the invoice, filling each in turn.
        def key_of(l: dict) -> str:
            return product_key({"id": str(l["_id"]), "productCode": l["productCode"], "description": l["description"]})

        key = key_of(next(l for l in fresh["lines"] if l["_id"] == line["_id"]))
        same_product = [l for l in fresh["lines"] if l["unit"] == UNIT and key_of(l) == key]
        received = received_by_line(db, actor, [invoice["_id"]], session)
        parts = allocate(fields["total"], [{"id": str(l["_id"]), "pending": (l["orderedQty"] or 0) - received.get(str(l["_id"]), 0)} for l in same_product])
        receipt = {
            "_id": ObjectId(),
            "teamId": actor.team_id,
            "photoId": photo["_id"],
            "batchId": photo["batchId"],
            "invoiceId": invoice["_id"],
            "invoiceLineId": line["_id"],
            "allocations": [{"invoiceLineId": ObjectId(p["id"]), "qty": p["qty"]} for p in parts],
            "status": "confirmed",
            **fields,
            "confirmed": at,
            "voided": None,
        }
        db.receipts.insert_one(receipt, session=session)
        stock.receive(db, session, receipt, fresh, at)
        kept = db.photos.update_one(
            {"_id": photo["_id"], "teamId": actor.team_id, "state": {"$ne": "discarded"}},
            {"$set": {**fields, **_marked(data, photo), "invoiceLineId": line["_id"], "state": "edited"}},
            session=session,
        )
        if kept.matched_count == 0:
            raise not_found("This item was removed a moment ago.")
        return receipt

    try:
        receipt = db.transaction(work)
    except Exception as error:
        winner = _active_receipt(db, actor, photo["_id"]) if is_duplicate_key(error) else None
        if not winner:
            raise
        return {"alreadyConfirmed": True, "receipt": receipt_view(winner)}
    return {"alreadyConfirmed": False, "receipt": receipt_view(receipt)}


def void_receipt(db, actor: Actor, photo_id: ObjectId, reason: str) -> None:
    """
    Takes a receipt back out of the balance and its units out of stock, together. The voided
    record stays as history. Refused when its units are no longer all in stock.
    """
    photo = _find_photo(db, actor, photo_id)
    voided = {**stamp(actor), "reason": reason}

    def work(session):
        receipt = db.receipts.find_one_and_update(
            {"teamId": actor.team_id, "photoId": photo["_id"], "status": "confirmed"},
            {"$set": {"status": "voided", "voided": voided}},
            session=session,
            return_document=ReturnDocument.AFTER,
        )
        if not receipt:
            return
        invoice = db.invoices.find_one({"_id": receipt["invoiceId"], "teamId": actor.team_id}, {"supplier": 1, "lines": 1}, session=session)
        if not invoice:
            raise not_found("The invoice for this receipt is missing.")
        stock.unreceive(db, session, receipt, invoice, voided, reason)

    db.transaction(work)
