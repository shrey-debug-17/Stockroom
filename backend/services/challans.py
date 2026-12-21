"""
Delivery challans, from the register finance keeps in Excel. A challan's goods leave stock when
its dispatch is confirmed in the store (services/dispatch.py), with photos and the boxes packed.
Challans uploaded before dispatch existed took stock out on upload; they are marked
{"by": "register"} and stay that way. The whole register can be uploaded again at any time: each
challan is matched by its number and date and only what changed is applied, so nothing is taken
out twice.

A line only takes units out of stock when the product was received through Stockroom on or before
the challan's date, and the challan isn't for trial: goods out for trial ("for trial", "will get
back") come back, so they stay counted until finance changes the status. Goods sent before
Stockroom recorded them came from stock it never counted, so taking them out would make the count
wrong.
"""

import io
from datetime import timedelta

from bson import Binary, ObjectId
from pymongo import UpdateOne

from ..core import Actor, invalid, iso, not_found, now, stamp, stamp_view
from ..rules.challan_sheet import parse_csv, parse_register, status_kind
from ..rules.js import re
from ..rules.quantity import round_qty
from ..rules.supplier import supplier_key
from .stock import logos_for

SLACK = 1e-6
MAX_ROWS = 50_000

# ----------------------------------------------------------------- reading


def read_register(data: bytes) -> list[dict]:
    """The register's rows from an .xlsx or .csv file: [{n, cells}]."""
    if len(data) >= 4 and data[:4] == b"\xd0\xcf\x11\xe0":
        raise invalid("This is an old .xls file. Open it in Excel and save it as .xlsx (Excel Workbook) or CSV, then upload that.")
    if len(data) >= 2 and data[:2] == b"PK":
        return _read_workbook(data)
    text = data.decode("utf-8", errors="replace")
    if "\x00" in text:
        raise invalid("That file couldn't be read. Upload the register as an Excel .xlsx file or a CSV file.")
    return [{"n": i + 1, "cells": cells} for i, cells in enumerate(parse_csv(text)[:MAX_ROWS])]


def _value(value):
    if value is None:
        return None
    if isinstance(value, bool):
        return "true" if value else "false"
    return value


def _read_workbook(data: bytes) -> list[dict]:
    from openpyxl import load_workbook

    try:
        # Values only, as last calculated. Excel keeps a merged cell's value in its first cell and
        # leaves the cells it covers empty, so a merged quantity counts once.
        book = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    except Exception as error:  # noqa: BLE001
        raise invalid("That file couldn't be read as an Excel workbook. Save it as .xlsx and try again.") from error
    # The first sheet that reads as a register: a workbook can also hold notes or summaries.
    first = None
    try:
        for sheet in book.worksheets:
            rows = []
            for n, values in enumerate(sheet.iter_rows(values_only=True), start=1):
                if n > MAX_ROWS:
                    break
                cells = [_value(v) for v in values]
                if all(c is None or c == "" for c in cells):
                    continue
                rows.append({"n": n, "cells": cells})
            if first is None:
                first = rows
            if parse_register(rows)["challans"]:
                return rows
    finally:
        book.close()
    return first or []


# ---------------------------------------------------------------- applying


def _indian_day(moment) -> str:
    """Calendar day in India of a moment, to compare with a challan's date."""
    return iso(moment + timedelta(minutes=330))[:10]


def _products_by_key(products: list[dict]) -> dict[str, dict]:
    """Which product each folded model is, preferring the one received under that very code."""
    out: dict[str, dict] = {}
    for p in products:
        for c in p["codes"]:
            if c not in out or p["key"] == f"code:{c}":
                out[c] = p
    return out


def start_dispatch(db, team_id: ObjectId) -> None:
    """
    Once per team, when dispatch is first used: every challan already uploaded took its stock out
    when the register was uploaded, so it is marked as gone that way and needs no dispatch.
    """
    team = db.teams.find_one({"_id": team_id}, {"dispatchSince": 1})
    if not team or team.get("dispatchSince"):
        return
    db.challans.update_many({"teamId": team_id, "dispatch": {"$exists": False}}, [{"$set": {"dispatch": {"by": "register", "at": "$updated"}}}])
    db.teams.update_one({"_id": team_id, "dispatchSince": {"$exists": False}}, {"$set": {"dispatchSince": now()}})


def start_dispatch_everywhere(db) -> None:
    for t in list(db.teams.find({"dispatchSince": {"$exists": False}}, {"_id": 1})):
        start_dispatch(db, t["_id"])


def is_dispatched(challan: dict | None) -> bool:
    """Its goods have physically left: dispatched in the store, or uploaded before dispatch existed."""
    d = (challan or {}).get("dispatch")
    return bool(d) and (d.get("by") == "register" or d.get("status") == "confirmed")


def parsed_of(c: dict) -> dict:
    """A saved challan as the register reader gives it, to apply it again."""
    return {
        "number": c["number"],
        "date": c["date"],
        "company": c["company"],
        "status": c["status"],
        "statusKind": status_kind(c["status"]),
        "salesPerson": c["salesPerson"],
        "lines": [{k: l[k] for k in ("key", "model", "qty", "serials", "rows", "note")} for l in c["lines"]],
    }


def _effect_of(challan: dict, line: dict, products: dict[str, dict], dispatched: bool) -> dict:
    product = products.get(line["key"])
    if not product:
        return {"productKey": None, "stock": "not-received"}
    if line["qty"] is None:
        return {"productKey": product["key"], "stock": "unclear"}
    if challan["date"] < _indian_day(product["firstReceivedAt"]):
        return {"productKey": product["key"], "stock": "before-stock"}
    # Out for trial: still ours, still counted, until the register says it was billed.
    if challan["statusKind"] == "trial":
        return {"productKey": product["key"], "stock": "on-trial"}
    # Still on the shelf until the store confirms it was packed and sent.
    if not dispatched:
        return {"productKey": product["key"], "stock": "awaiting-dispatch"}
    return {"productKey": product["key"], "stock": "out"}


def _lines_of(challan: dict, products: dict[str, dict], dispatched: bool) -> list[dict]:
    return [{**l, **_effect_of(challan, l, products, dispatched)} for l in challan["lines"]]


def _identity_of(c: dict) -> str:
    return f"{re.sub(r'\s+', '', c['number'].upper())}|{c['date']}"


HEADER = ("number", "date", "company", "status", "statusKind", "salesPerson")


def _header_of(c: dict) -> dict:
    return {k: c[k] for k in HEADER}


def _same(a: dict, header: dict, lines: list[dict]) -> bool:
    return _header_of(a) == header and a["lines"] == lines


def apply_challan(db, session, actor: Actor, at: dict, parsed: dict, import_id: ObjectId, from_upload: bool = True, kind: str | None = None) -> str:
    """
    Saves one challan and moves stock by the difference between what its lines should have taken
    out and what the ledger says they took. Runs inside a transaction. Returns added, changed or
    unchanged. A dispatch passes from_upload=False, so the challan still shows its last upload, and
    may name the kind of stock move (an undone dispatch).
    """
    team_id = actor.team_id
    identity = _identity_of(parsed)
    existing = db.challans.find_one({"teamId": team_id, "identity": identity}, session=session)
    id = existing["_id"] if existing else ObjectId()
    keys = [l["key"] for l in parsed["lines"]]
    products = _products_by_key(list(db.products.find({"teamId": team_id, "codes": {"$in": keys}}, {"key": 1, "codes": 1, "firstReceivedAt": 1}, session=session)))
    lines = _lines_of(parsed, products, is_dispatched(existing))

    # What the ledger already took out for this challan, by line and product.
    taken: dict[tuple[str, str], float] = {}
    for g in db.stock_moves.aggregate(
        [{"$match": {"teamId": team_id, "source.challanId": id}}, {"$group": {"_id": {"line": "$source.lineKey", "product": "$productKey"}, "qty": {"$sum": "$qty"}}}],
        session=session,
    ):
        taken[(g["_id"]["line"], g["_id"]["product"])] = -g["qty"]
    wanted: dict[tuple[str, str], float] = {}
    for l in lines:
        if l["stock"] == "out" and l["productKey"]:
            pair = (l["key"], l["productKey"])
            wanted[pair] = round_qty(wanted.get(pair, 0) + l["qty"])

    moved = False
    for pair in dict.fromkeys([*taken, *wanted]):
        line_key, product_key = pair
        before = taken.get(pair, 0)
        delta = round_qty(wanted.get(pair, 0) - before)
        if abs(delta) <= SLACK:
            continue
        moved = True
        db.stock_moves.insert_one(
            {
                "_id": ObjectId(),
                "teamId": team_id,
                "productKey": product_key,
                "locationId": None,
                "qty": -delta,
                "kind": kind or ("sent_out_changed" if before > SLACK else "sent_out"),
                "sourceKey": f"challan:{id}:{line_key}:{product_key}:{import_id}",
                "source": {"challanId": id, "lineKey": line_key},
                "party": parsed["company"],
                "at": at,
                "day": parsed["date"],
            },
            session=session,
        )
        db.products.update_one({"teamId": team_id, "key": product_key}, {"$inc": {"onHand": -delta}}, session=session)
        db.stock.update_one(
            {"teamId": team_id, "productKey": product_key, "locationId": None},
            {"$inc": {"onHand": -delta}, "$setOnInsert": {"_id": ObjectId(), "firstReceivedAt": at["at"]}},
            upsert=True,
            session=session,
        )

    header = _header_of(parsed)
    if existing and not moved and _same(existing, header, lines):
        return "unchanged"
    if not from_upload:
        db.challans.update_one({"_id": id}, {"$set": {"lines": lines}}, session=session)
        return "changed"
    db.challans.update_one(
        {"teamId": team_id, "identity": identity},
        {"$set": {**header, "lines": lines, "importId": import_id, "updated": at}, "$setOnInsert": {"_id": id, "teamId": team_id, "identity": identity, "created": at}},
        upsert=True,
        session=session,
    )
    return "changed" if existing else "added"


def import_register(db, actor: Actor, data: bytes, file_name: str) -> dict:
    """
    Reads an uploaded register and brings challans and stock in line with it. Challans not in the
    file are left as they are, so uploading only this month's rows is fine too.
    """
    parsed = parse_register(read_register(data))
    if not parsed["challans"]:
        raise invalid(parsed["problems"][0] if parsed["problems"] else "No challans were found in that file.")
    team_id = actor.team_id
    start_dispatch(db, team_id)
    at = stamp(actor)
    import_id = ObjectId()

    # Most rows of a long register haven't changed, and most old challans can't touch stock, so
    # only challans that might are written in a transaction; the rest are saved in one go.
    existing = list(db.challans.find({"teamId": team_id, "identity": {"$in": [_identity_of(c) for c in parsed["challans"]]}}))
    products = list(db.products.find({"teamId": team_id}, {"key": 1, "codes": 1, "firstReceivedAt": 1}))
    by_identity = {c["identity"]: c for c in existing}
    known = _products_by_key(products)
    counts = {"added": 0, "changed": 0, "unchanged": 0}
    plain = []
    for challan in parsed["challans"]:
        before = by_identity.get(_identity_of(challan))
        lines = _lines_of(challan, known, is_dispatched(before))
        if before and _same(before, _header_of(challan), lines):
            counts["unchanged"] += 1
            continue
        touches_stock = any(l["stock"] == "out" for l in lines) or any(l["stock"] == "out" for l in (before or {}).get("lines", []))
        if touches_stock:
            counts[db.transaction(lambda session, c=challan: apply_challan(db, session, actor, at, c, import_id))] += 1
            continue
        plain.append(
            UpdateOne(
                {"teamId": team_id, "identity": _identity_of(challan)},
                {
                    "$set": {**_header_of(challan), "lines": lines, "importId": import_id, "updated": at},
                    "$setOnInsert": {"_id": ObjectId(), "teamId": team_id, "identity": _identity_of(challan), "created": at},
                },
                upsert=True,
            )
        )
        counts["changed" if before else "added"] += 1
    if plain:
        db.challans.bulk_write(plain, ordered=False)

    db.challan_imports.insert_one(
        {
            "_id": import_id,
            "teamId": team_id,
            "fileName": file_name[:200],
            "at": at,
            "challans": len(parsed["challans"]),
            "added": counts["added"],
            "changed": counts["changed"],
            "problems": parsed["problems"][:100],
            "workbook": Binary(data),
        }
    )
    return {"challans": len(parsed["challans"]), **counts, "problems": parsed["problems"]}


# ------------------------------------------------------------------- views


def _units_of(lines: list[dict], only: str | None = None) -> float:
    return round_qty(sum(l["qty"] for l in lines if l["qty"] is not None and (not only or l["stock"] == only)))


def dispatch_state(c: dict) -> str:
    """register: went out on upload, before dispatch. waiting, packing or dispatched otherwise."""
    d = c.get("dispatch")
    if not d:
        return "waiting"
    if d.get("by") == "register":
        return "register"
    return "dispatched" if d.get("status") == "confirmed" else "packing"


def list_challans(db, actor: Actor) -> dict:
    challans = list(db.challans.find({"teamId": actor.team_id}).sort([("date", -1), ("_id", -1)]).limit(1000))
    last = db.challan_imports.find_one({"teamId": actor.team_id}, {"workbook": 0}, sort=[("at.at", -1)])
    return {
        "challans": [
            {
                "id": str(c["_id"]),
                "number": c["number"],
                "date": c["date"],
                "company": c["company"],
                "status": c["status"],
                "statusKind": c["statusKind"],
                "salesPerson": c["salesPerson"],
                "lines": len(c["lines"]),
                "units": _units_of(c["lines"]),
                "out": _units_of(c["lines"], "out"),
                "onTrial": _units_of(c["lines"], "on-trial"),
                "unclear": sum(1 for l in c["lines"] if l["stock"] == "unclear"),
                "models": " ".join(l["model"] for l in c["lines"]),
                "dispatch": dispatch_state(c),
            }
            for c in challans
        ],
        "lastImport": {
            "at": stamp_view(last["at"]),
            "fileName": last["fileName"],
            "challans": last["challans"],
            "added": last["added"],
            "changed": last["changed"],
            "problems": last["problems"],
        }
        if last
        else None,
    }


def get_challan(db, actor: Actor, id: ObjectId) -> dict:
    c = db.challans.find_one({"_id": id, "teamId": actor.team_id})
    if not c:
        raise not_found("This challan isn't in Stockroom.")
    # Each product's supplier, for lines that are products in stock.
    keys = [l["productKey"] for l in c["lines"] if l.get("productKey")]
    products = {p["key"]: p for p in db.products.find({"teamId": actor.team_id, "key": {"$in": keys}}, {"key": 1, "supplier": 1, "name": 1})}
    logos = logos_for(db, actor.team_id, [p["supplier"] for p in products.values()])

    def line_view(l: dict) -> dict:
        product = products.get(l["productKey"]) if l.get("productKey") else None
        key = supplier_key(product["supplier"]) if product else ""
        return {
            "key": l["key"],
            "model": l["model"],
            "qty": l["qty"],
            "serials": l["serials"],
            "rows": l["rows"],
            "note": l["note"],
            "productKey": l.get("productKey"),
            "stock": l["stock"],
            "name": product["name"] if product else "",
            "supplier": product["supplier"] if product else "",
            "supplierKey": key,
            "logo": logos.get(key),
        }

    return {
        "id": str(c["_id"]),
        "number": c["number"],
        "date": c["date"],
        "company": c["company"],
        "status": c["status"],
        "statusKind": c["statusKind"],
        "salesPerson": c["salesPerson"],
        "updated": stamp_view(c["updated"]),
        "dispatch": dispatch_state(c),
        "lines": [line_view(l) for l in c["lines"]],
    }


# ------------------------------------------------------------------ trials


def trial_list(db, actor: Actor) -> dict:
    """
    Everything out on trial, by customer, longest out first, so nothing is forgotten. A trial
    counts from the day it was dispatched, or the challan's date before dispatch existed.
    """
    from datetime import date

    today = date.fromisoformat(_indian_day(now()))
    found = list(db.challans.find({"teamId": actor.team_id, "statusKind": "trial"}).sort([("date", 1), ("_id", 1)]).limit(2000))
    keys = {l["productKey"] for c in found for l in c["lines"] if l.get("productKey")}
    names = {p["key"]: p["name"] for p in db.products.find({"teamId": actor.team_id, "key": {"$in": list(keys)}}, {"key": 1, "name": 1})}
    customers: dict[str, dict] = {}
    for c in found:
        state = dispatch_state(c)
        dispatched_at = (c.get("dispatch") or {}).get("at") if state == "dispatched" else None
        since = _indian_day(dispatched_at["at"]) if dispatched_at else c["date"]
        days = max(0, (today - date.fromisoformat(since)).days)
        units = _units_of(c["lines"])
        name = c["company"] or "Company not written"
        customer = customers.setdefault(name.upper(), {"company": name, "units": 0.0, "daysOut": 0, "challans": []})
        customer["units"] = round_qty(customer["units"] + units)
        customer["daysOut"] = max(customer["daysOut"], days)
        customer["challans"].append(
            {
                "id": str(c["_id"]),
                "number": c["number"],
                "date": c["date"],
                "status": c["status"],
                "salesPerson": c["salesPerson"],
                "dispatch": state,
                "since": since,
                "daysOut": days,
                "units": units,
                "lines": [
                    {"model": l["model"], "name": names.get(l.get("productKey") or "", ""), "qty": l["qty"], "productKey": l.get("productKey")}
                    for l in c["lines"]
                ],
            }
        )
    ordered = sorted(customers.values(), key=lambda x: (-x["daysOut"], x["company"].upper()))
    for x in ordered:
        x["challans"].sort(key=lambda c: -c["daysOut"])
    return {"customers": ordered, "units": round_qty(sum(x["units"] for x in ordered)), "challans": len(found)}
