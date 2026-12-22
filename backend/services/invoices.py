"""Supplier invoices: drafts read from a document, confirmed, reopened and balanced against receipts."""

import unicodedata

from bson import ObjectId
from bson.regex import Regex

from ..core import Actor, AppError, conflict, invalid, iso, not_found, now, stamp, stamp_view
from ..db import is_duplicate_key
from ..rules.invoice_parser import parse_invoice
from ..rules.learned import known_code, known_number, known_supplier
from ..rules.js import re
from ..rules.quantity import UNIT, round_qty
from ..rules.reconcile import balance_of, progress_of
from ..rules.supplier import supplier_key
from . import stock
from .files import FileStore

LIST_LIMIT = 100
MAX_INVOICES = 5000
"""The most invoices added up for the suppliers and the reports."""
MAX_LINES = 500


def _fold(s: str) -> str:
    # Letters of another script (Gujarati, Hindi) are kept: without them, every such name would be
    # the same empty text, and two suppliers' invoice 101 would look like one invoice.
    others = "".join(ch for ch in unicodedata.normalize("NFC", s) if ord(ch) > 0x2FF and unicodedata.category(ch)[0] in "LMN")
    return re.sub(r"[^a-z0-9]", "", s.lower()) + others


def identity_of(supplier: str, number: str) -> str:
    return f"{_fold(supplier)}|{_fold(number)}"


def received_by_line(db, actor: Actor, invoice_ids: list[ObjectId] | None, session=None) -> dict[str, float]:
    """Confirmed quantities per invoice line, always added up from the receipts themselves. None means every invoice."""
    of = {} if invoice_ids is None else {"invoiceId": {"$in": invoice_ids}}
    sums = db.receipts.aggregate(
        [
            {"$match": {"teamId": actor.team_id, **of, "status": "confirmed"}},
            # Receipts made before splitting existed hold the whole total on their one line.
            {"$project": {"parts": {"$ifNull": ["$allocations", [{"invoiceLineId": "$invoiceLineId", "qty": "$total"}]]}}},
            {"$unwind": "$parts"},
            {"$group": {"_id": "$parts.invoiceLineId", "total": {"$sum": "$parts.qty"}}},
        ],
        session=session,
    )
    return {str(s["_id"]): round_qty(s["total"]) for s in sums}


def line_views(invoice: dict, received: dict[str, float]) -> list[dict]:
    return [
        {
            "id": str(l["_id"]),
            "productCode": l["productCode"],
            "description": l["description"],
            "orderedQty": l["orderedQty"],
            "unit": l["unit"],
            "serials": l.get("serials", []),
            "balance": balance_of(l["orderedQty"] or 0, received.get(str(l["_id"]), 0)),
        }
        for l in invoice["lines"]
    ]


def find_invoice(db, actor: Actor, id: ObjectId) -> dict:
    invoice = db.invoices.find_one({"_id": id, "teamId": actor.team_id, "status": {"$ne": "discarded"}})
    if not invoice:
        raise not_found("This invoice doesn't exist or belongs to another team.")
    return invoice


def summarise(invoice: dict, received: dict[str, float]) -> dict:
    """One row of an invoice list, with its totals across all lines."""
    balances = [balance_of(l["orderedQty"] or 0, received.get(str(l["_id"]), 0)) for l in invoice["lines"]]

    def total(key: str) -> float:
        return round_qty(sum(b[key] for b in balances))

    return {
        "id": str(invoice["_id"]),
        "status": invoice["status"],
        "supplier": invoice["supplier"],
        "supplierKey": supplier_key(invoice["supplier"]),
        "fromEmail": (invoice.get("source") or {}).get("kind") == "email",
        "invoiceNumber": invoice["invoiceNumber"],
        "invoiceDate": invoice["invoiceDate"],
        "lineCount": len(invoice["lines"]),
        "progress": progress_of(balances),
        "totals": {"ordered": total("ordered"), "received": total("received"), "pending": total("pending"), "excess": total("excess")},
    }


# What a row of the invoice list needs. The lists open often, so the lines' text and what was read stay in the database.
SUMMARY = dict.fromkeys(("status", "supplier", "invoiceNumber", "invoiceDate", "source.kind", "lines._id", "lines.orderedQty"), 1)


def all_summaries(db, actor: Actor) -> list[dict]:
    """Every invoice with its totals, the last changed first."""
    invoices = db.invoices.find({"teamId": actor.team_id, "status": {"$in": ["draft", "confirmed"]}}, SUMMARY).sort("updatedAt", -1).limit(MAX_INVOICES)
    received = received_by_line(db, actor, None)
    return [summarise(i, received) for i in invoices]


def list_invoices(db, actor: Actor, search: str) -> dict:
    term = search.strip()
    query: dict = {"teamId": actor.team_id, "status": {"$in": ["draft", "confirmed"]}}
    if term:
        pattern = Regex(re.escape(term), "i")
        query["$or"] = [{"invoiceNumber": pattern}, {"supplier": pattern}, {"lines.productCode": pattern}, {"lines.description": pattern}]
    invoices = list(db.invoices.find(query, SUMMARY).sort("updatedAt", -1).limit(LIST_LIMIT + 1))
    shown = invoices[:LIST_LIMIT]
    received = received_by_line(db, actor, [i["_id"] for i in shown])
    return {"more": len(invoices) > LIST_LIMIT, "invoices": [summarise(i, received) for i in shown]}


def get_invoice(db, actor: Actor, id: ObjectId) -> dict:
    invoice = find_invoice(db, actor, id)
    received = received_by_line(db, actor, [id])
    file = db.files.find_one({"_id": invoice["fileId"], "teamId": actor.team_id}) if invoice.get("fileId") else None
    same_file = _other_invoice_with_file(db, actor, invoice, file["sha256"]) if file else None
    reading = invoice.get("reading")
    source = invoice.get("source")
    return {
        "id": str(invoice["_id"]),
        "status": invoice["status"],
        "version": invoice["version"],
        "supplier": invoice["supplier"],
        "invoiceNumber": invoice["invoiceNumber"],
        "invoiceDate": invoice["invoiceDate"],
        "lines": line_views(invoice, received),
        "file": {"id": str(file["_id"]), "mime": file["mime"], "name": file["originalName"]} if file else None,
        "duplicateFileOf": {"id": str(same_file["_id"]), "invoiceNumber": same_file["invoiceNumber"]} if same_file else None,
        "reading": {
            "supplier": reading["supplier"],
            "invoiceNumber": reading["invoiceNumber"],
            "invoiceDate": reading["invoiceDate"],
            "lines": [
                {"lineId": str(l["lineId"]), "productCode": l["productCode"], "orderedQty": l["orderedQty"], "printed": l.get("printed")}
                for l in reading["lines"]
            ],
            "total": reading.get("total"),
            "text": reading["text"],
        }
        if reading
        else None,
        "created": stamp_view(invoice["created"]),
        "history": [{"action": h["action"], **stamp_view(h)} for h in invoice["history"]],
        "fromEmail": {"from": source["from"], "subject": source["subject"], "sentAt": iso(source.get("sentAt"))} if source else None,
    }


def _other_invoice_with_file(db, actor: Actor, invoice: dict, sha256: str) -> dict | None:
    copies = [c["_id"] for c in db.files.find({"teamId": actor.team_id, "sha256": sha256}, {"_id": 1})]
    return db.invoices.find_one({"teamId": actor.team_id, "_id": {"$ne": invoice["_id"]}, "fileId": {"$in": copies}, "status": {"$ne": "discarded"}})


def create_invoice(db, actor: Actor, file_id: ObjectId | None, source: dict | None = None) -> str:
    if file_id and not db.files.find_one({"_id": file_id, "teamId": actor.team_id, "removedAt": {"$exists": False}}):
        raise not_found("The uploaded file wasn't found. Upload it again.")
    doc = {
        "_id": ObjectId(),
        "teamId": actor.team_id,
        "status": "draft",
        "version": 1,
        "fileId": file_id,
        "supplier": "",
        "invoiceNumber": "",
        "identity": "|",
        "invoiceDate": None,
        "lines": [],
        "reading": None,
        "created": stamp(actor),
        "updatedAt": now(),
        "history": [],
    }
    if source:
        doc["source"] = source
    db.invoices.insert_one(doc)
    return str(doc["_id"])


def _stale() -> AppError:
    return conflict("Someone else changed this invoice. Reload it to see the latest version, then make your change again.")


def learn_from_history(db, actor: Actor, found: dict, text: dict) -> dict:
    """
    Corrects a reading with what the team's confirmed invoices taught: how each supplier writes its
    name, the shape of its invoice numbers and the product codes it sends.
    """
    history = list(
        db.invoices.find({"teamId": actor.team_id, "status": "confirmed", "supplier": {"$ne": ""}}, {"supplier": 1, "invoiceNumber": 1, "lines.productCode": 1})
        .sort("_id", -1)
        .limit(400)
    )
    if not history:
        return found
    page = "\n".join(text.get(k) or "" for k in ("heading", "full", "header"))
    found = {**found, "supplier": known_supplier(found["supplier"], page, list(dict.fromkeys(h["supplier"] for h in history)))}
    same = [h for h in history if supplier_key(h["supplier"]) == supplier_key(found["supplier"])]
    if not same:
        return found
    tokens = re.findall(r"[A-Z0-9][A-Z0-9/\-|!]{4,}[A-Z0-9]", page, flags=re.I)
    found["invoiceNumber"] = known_number(found["invoiceNumber"], tokens, [h["invoiceNumber"] for h in same if h.get("invoiceNumber")])
    codes = list(dict.fromkeys(l["productCode"] for h in same for l in h.get("lines", []) if l.get("productCode")))
    found["lines"] = [{**l, "productCode": known_code(l["productCode"], codes)} for l in found["lines"]]
    return found


def _read(db, actor: Actor, text: dict) -> dict:
    """
    A text read into fields, no longer than the form takes. Without this, a badly garbled page
    could give a value that nobody could save.
    """
    found = learn_from_history(db, actor, parse_invoice(text), text)

    def line(l: dict) -> dict:
        qty = l["orderedQty"]
        return {
            **l,
            "productCode": l["productCode"][:80].strip(),
            "description": l["description"][:300].strip(),
            "orderedQty": qty if qty is not None and 0 < qty <= 10_000_000 else None,
            "serials": (l.get("serials") or [])[:2000],
        }

    return {**found, "supplier": found["supplier"][:200].strip(), "invoiceNumber": found["invoiceNumber"][:80].strip(), "lines": [line(l) for l in found["lines"][:MAX_LINES]]}


def try_invoice_reading(db, actor: Actor, text: dict) -> dict:
    """What a text would be read as. The live scan asks this while the camera is still over the paper."""
    found = _read(db, actor, text)
    return {
        "supplier": found["supplier"],
        "invoiceNumber": found["invoiceNumber"],
        "invoiceDate": found["invoiceDate"],
        "lines": [{k: l[k] for k in ("productCode", "description", "orderedQty", "serials")} for l in found["lines"]],
        "total": found["total"],
    }


def apply_invoice_reading(db, actor: Actor, id: ObjectId, text: dict, replace: bool) -> None:
    """
    Stores an OCR reading as suggestions on a draft. Values a person already typed are kept unless
    they asked to replace them.
    """
    invoice = find_invoice(db, actor, id)
    if invoice["status"] != "draft":
        raise conflict("This invoice is already confirmed. Reopen it before reading the document again.")
    found = _read(db, actor, text)
    supplier = (found["supplier"] or invoice["supplier"]) if replace else (invoice["supplier"] or found["supplier"])
    invoice_number = (found["invoiceNumber"] or invoice["invoiceNumber"]) if replace else (invoice["invoiceNumber"] or found["invoiceNumber"])
    has_receipts = len(lines_with_receipts(db, actor, id)) > 0
    use_found_lines = bool(found["lines"]) and not has_receipts and (replace or not invoice["lines"])
    # "5 Boxes" is not 5 units, so that quantity is left for a person to enter.
    found_lines = []
    for l in found["lines"]:
        printed_elsewise = l["unit"] != UNIT and l["orderedQty"] is not None
        found_lines.append(
            {
                "line": {
                    "_id": ObjectId(),
                    "productCode": l["productCode"],
                    "description": l["description"],
                    "orderedQty": None if printed_elsewise else l["orderedQty"],
                    "unit": UNIT,
                    **({"serials": l["serials"]} if l.get("serials") else {}),
                },
                "printed": {"quantity": l["orderedQty"], "unit": l["unit"]} if printed_elsewise else None,
            }
        )
    lines = [f["line"] for f in found_lines] if use_found_lines else invoice["lines"]
    if replace:
        invoice_date = found["invoiceDate"] if found["invoiceDate"] is not None else invoice["invoiceDate"]
    else:
        invoice_date = invoice["invoiceDate"] if invoice["invoiceDate"] is not None else found["invoiceDate"]
    reading_lines = (
        [{"lineId": f["line"]["_id"], "productCode": f["line"]["productCode"], "orderedQty": f["line"]["orderedQty"], "printed": f["printed"]} for f in found_lines]
        if use_found_lines
        else ((invoice.get("reading") or {}).get("lines") or [])
    )
    result = db.invoices.update_one(
        {"_id": id, "teamId": actor.team_id, "status": "draft", "version": invoice["version"]},
        {
            "$set": {
                "supplier": supplier,
                "invoiceNumber": invoice_number,
                "identity": identity_of(supplier, invoice_number),
                "invoiceDate": invoice_date,
                "lines": lines,
                "reading": {
                    "supplier": found["supplier"],
                    "invoiceNumber": found["invoiceNumber"],
                    "invoiceDate": found["invoiceDate"],
                    "lines": reading_lines,
                    "total": found["total"],
                    "text": text["full"][:20_000],
                    "at": now(),
                },
                "updatedAt": now(),
            },
            "$inc": {"version": 1},
        },
    )
    if result.matched_count == 0:
        raise _stale()


def lines_with_receipts(db, actor: Actor, invoice_id: ObjectId) -> set[str]:
    query = {"teamId": actor.team_id, "invoiceId": invoice_id, "status": "confirmed"}
    chosen = db.receipts.distinct("invoiceLineId", query)
    split = db.receipts.distinct("allocations.invoiceLineId", query)
    return {str(i) for i in [*chosen, *split]}


def save_invoice(db, actor: Actor, data: dict, confirm: bool) -> None:
    """data: {id: ObjectId, version, supplier, invoiceNumber, invoiceDate, lines: [{id?: ObjectId, productCode, description, orderedQty}]}"""
    current = find_invoice(db, actor, data["id"])
    if current["status"] != "draft":
        raise conflict("This invoice is confirmed. Reopen it to make changes.")
    if current["version"] != data["version"]:
        raise _stale()

    existing = {str(l["_id"]): l for l in current["lines"]}
    lines = []
    for l in data["lines"]:
        if l.get("id") and str(l["id"]) not in existing:
            raise _stale()
        lines.append(
            {
                "_id": l.get("id") or ObjectId(),
                "productCode": l["productCode"],
                "description": l["description"],
                "orderedQty": None if l["orderedQty"] is None else round_qty(l["orderedQty"]),
                "unit": UNIT,
                # Serial numbers come from reading the document and stay with their line.
                **({"serials": existing[str(l["id"])]["serials"]} if l.get("id") and existing[str(l["id"])].get("serials") else {}),
            }
        )
    kept = {str(l["_id"]): l for l in lines}
    if len(kept) != len(lines):
        raise invalid("The same line was sent twice. Reload the invoice and try again.")
    for line_id in lines_with_receipts(db, actor, data["id"]):
        before = existing.get(line_id)
        name = (before or {}).get("productCode") or (before or {}).get("description") or "A line"
        if line_id not in kept:
            raise conflict(f"{name} already has confirmed receipts. Undo those receipts before removing the line.")
        if before and kept[line_id]["unit"] != before["unit"]:
            raise conflict(f"{name} already has receipts counted in {before['unit']}. Undo them, then enter its quantity in units.")
    if confirm:
        _require_complete(data, lines)

    update: dict = {
        "$set": {
            "supplier": data["supplier"],
            "invoiceNumber": data["invoiceNumber"],
            "identity": identity_of(data["supplier"], data["invoiceNumber"]),
            "invoiceDate": data["invoiceDate"],
            "lines": lines,
            "updatedAt": now(),
        },
        "$inc": {"version": 1},
    }
    by = stamp(actor)
    if confirm:
        update["$set"]["status"] = "confirmed"
        update["$push"] = {"history": {"action": "confirmed", **by}}

    def work(session) -> None:
        result = db.invoices.update_one({"_id": data["id"], "teamId": actor.team_id, "status": "draft", "version": data["version"]}, update, session=session)
        if result.matched_count == 0:
            raise _stale()
        if confirm:
            # A product corrected after some of it was received: those units move to the right product.
            stock.follow_invoice(db, session, {**current, "supplier": data["supplier"], "lines": lines}, by)

    try:
        db.transaction(work)
    except Exception as error:
        if is_duplicate_key(error, "one_confirmed_copy_per_invoice"):
            raise conflict(
                f"Invoice {data['invoiceNumber']} from {data['supplier']} is already confirmed. Open that one instead of confirming it twice."
            ) from error
        raise


def _require_complete(data: dict, lines: list[dict]) -> None:
    missing = [
        m
        for m in (
            not data["supplier"] and "the supplier",
            not data["invoiceNumber"] and "the invoice number",
            not data["invoiceDate"] and "the invoice date",
            not lines and "at least one order line",
        )
        if m
    ]
    if missing:
        raise invalid(f"Before confirming, add {', '.join(missing)}.")
    for i, l in enumerate(lines):
        if not l["productCode"] and not l["description"]:
            raise invalid(f"Line {i + 1} needs a product code or a description.")
        if not l["orderedQty"] or l["orderedQty"] <= 0:
            raise invalid(f"Line {i + 1} needs an ordered quantity above zero.")


def reopen_invoice(db, actor: Actor, id: ObjectId) -> None:
    find_invoice(db, actor, id)
    db.invoices.update_one(
        {"_id": id, "teamId": actor.team_id, "status": "confirmed"},
        {"$set": {"status": "draft", "updatedAt": now()}, "$inc": {"version": 1}, "$push": {"history": {"action": "reopened", **stamp(actor)}}},
    )


def discard_invoice(db, store: FileStore, actor: Actor, id: ObjectId) -> None:
    """
    Deletes an unconfirmed invoice. Its document is deleted too, so a personal PDF that came in by
    mistake doesn't stay stored. The record stays, marked deleted, so the same email isn't taken in again.
    """
    invoice = find_invoice(db, actor, id)
    if invoice["status"] != "draft":
        raise conflict("Only an unconfirmed invoice can be removed.")

    # The invoice is changed first and the deliveries looked at after, in one transaction. Linking a
    # delivery touches the invoice too, so the two can't pass each other.
    def work(session) -> None:
        gone = db.invoices.update_one(
            {"_id": id, "teamId": actor.team_id, "status": "draft"},
            {"$set": {"status": "discarded", "updatedAt": now()}, "$inc": {"version": 1}, "$push": {"history": {"action": "discarded", **stamp(actor)}}},
            session=session,
        )
        if gone.matched_count == 0:
            raise _stale()
        if db.batches.find_one({"teamId": actor.team_id, "invoiceId": id}, session=session):
            raise conflict("A delivery is linked to this invoice. Open the delivery and unlink it first.")

    db.transaction(work)
    if invoice.get("fileId"):
        still_used = db.invoices.find_one({"teamId": actor.team_id, "fileId": invoice["fileId"], "status": {"$ne": "discarded"}}, {"_id": 1})
        photo = db.photos.find_one({"teamId": actor.team_id, "fileId": invoice["fileId"]}, {"_id": 1})
        if not still_used and not photo:
            file = db.files.find_one_and_update(
                {"_id": invoice["fileId"], "teamId": actor.team_id, "removedAt": {"$exists": False}}, {"$set": {"removedAt": now()}}
            )
            if file:
                store.remove(file["storageKey"])
