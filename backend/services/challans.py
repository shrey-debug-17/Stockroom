"""
Delivery challans, from the register finance keeps in Excel. A challan's goods leave stock when
its dispatch is confirmed in the store (services/dispatch.py), with photos and the boxes packed.
What was packed is what left, so a change to the register after that is shown, and doesn't move
stock by itself. The whole register can be uploaded again at any time: each challan is matched by
its number and date and only what changed is applied, so nothing is taken out twice.

Challans uploaded before dispatch existed took stock out on upload, and so do ones the owner
marks as already sent. Both carry {"by": "register"} and follow the register's quantities. They
only take out a product received through Stockroom on or before the challan's date: goods sent
earlier came from stock it never counted, so taking them out would make the count wrong.

Goods out for trial ("for trial", "will get back") come back, so they stay counted until finance
changes the status. If it then says they were returned, they are back and stay counted for good.
"""

import io
import zipfile
from datetime import date

from bson import Binary, ObjectId
from pymongo import UpdateOne

from ..core import Actor, AppError, conflict, indian_day, invalid, not_found, now, stamp, stamp_view
from ..rules.challan_sheet import parse_csv, parse_register, status_kind
from ..rules.dates import format_day
from ..rules.js import re
from ..rules.quantity import round_qty
from ..rules.supplier import supplier_key
from .stock import logos_for

SLACK = 1e-6
MAX_ROWS = 50_000
SHOWN = 1000
MAX_COLUMNS = 60
"""A sheet with a whole row coloured in can claim 16,000 columns. The register has about ten."""
MAX_UNPACKED = 120 * 1024 * 1024
"""An Excel file is a zip. A small one can unpack to more than the server's memory."""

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


UNREADABLE = "That file couldn't be read as an Excel workbook. Save it as .xlsx and try again."


def _sheet_rows(sheet) -> list[dict]:
    """One sheet's rows. They are read as they are asked for, so a damaged sheet only shows here."""
    rows = []
    try:
        for n, values in enumerate(sheet.iter_rows(max_row=MAX_ROWS, max_col=MAX_COLUMNS, values_only=True), start=1):
            cells = [_value(v) for v in values]
            if all(c is None or c == "" for c in cells):
                continue
            rows.append({"n": n, "cells": cells})
    except Exception as error:  # noqa: BLE001
        raise invalid(UNREADABLE) from error
    return rows


def _read_workbook(data: bytes) -> list[dict]:
    from openpyxl import load_workbook

    try:
        with zipfile.ZipFile(io.BytesIO(data)) as packed:
            unpacked = sum(f.file_size for f in packed.infolist())
    except Exception as error:  # noqa: BLE001
        raise invalid(UNREADABLE) from error
    if unpacked > MAX_UNPACKED:
        raise invalid("That workbook is too large to read. Save only the register's own sheet, without pictures, and upload that.")
    try:
        # Values only, as last calculated. Excel keeps a merged cell's value in its first cell and
        # leaves the cells it covers empty, so a merged quantity counts once.
        book = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    except Exception as error:  # noqa: BLE001
        raise invalid(UNREADABLE) from error
    # The first sheet that reads as a register: a workbook can also hold notes or summaries.
    first = None
    try:
        for sheet in book.worksheets:
            rows = _sheet_rows(sheet)
            if first is None:
                first = rows
            if parse_register(rows)["challans"]:
                return rows
    finally:
        book.close()
    return first or []


# ---------------------------------------------------------------- applying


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


def _gone_by(challan: dict | None) -> str:
    """How its goods left: "store" (packed and confirmed there), "register" (on its word alone), or "" while they haven't."""
    d = (challan or {}).get("dispatch") or {}
    return "register" if d.get("by") == "register" else "store" if d.get("status") == "confirmed" else ""


def _packed(challan: dict) -> dict[str, dict]:
    return {p["key"]: p for p in (challan.get("dispatch") or {}).get("packed", [])}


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


def _effect_of(challan: dict, line: dict, product: dict | None, before: dict | None) -> str:
    """What a line did to stock. `before` is the challan as saved, which knows how its goods left."""
    if not product:
        return "not-received"
    gone = _gone_by(before)
    if gone == "store":
        if line["key"] not in _packed(before):
            return "not-packed"
        # Sent before the first units of it were counted in, later the same day even.
        if before["dispatch"]["at"]["at"] < product["firstReceivedAt"]:
            return "before-stock"
    elif line["qty"] is None:
        return "unclear"
    elif gone == "register" and challan["date"] < indian_day(product["firstReceivedAt"]):
        return "before-stock"
    # Out for trial: still ours, still counted, until the register says it was billed.
    if challan["statusKind"] == "trial":
        return "on-trial"
    # It was out for trial and the register now says it was returned: it's back on the shelf.
    if challan["statusKind"] == "returned" and _was_trial(before):
        return "came-back"
    # Still on the shelf until the store confirms it was packed and sent.
    return "out" if gone else "awaiting-dispatch"


def _lines_of(challan: dict, products: dict[str, dict], before: dict | None) -> list[dict]:
    packed = _packed(before) if _gone_by(before) == "store" else None
    lines = []
    for l in challan["lines"]:
        product = products.get(l["key"])
        line = {**l, "productKey": product["key"] if product else None, "stock": _effect_of(challan, l, product, before)}
        if packed is not None:
            line["sent"] = packed[l["key"]]["qty"] if l["key"] in packed else 0
        lines.append(line)
    return lines


def _taken_by(challan: dict, lines: list[dict], products: dict[str, dict], before: dict | None) -> dict[tuple[str, str], float]:
    """The units a challan should have taken out of stock, by line and product."""
    out: dict[tuple[str, str], float] = {}

    def add(key: str, product_key: str, qty: float) -> None:
        out[(key, product_key)] = round_qty(out.get((key, product_key), 0) + qty)

    if _gone_by(before) == "store":
        # What was packed left, whatever the register has been changed to since.
        for item in _packed(before).values():
            product = products.get(item["key"])
            if product and _effect_of(challan, item, product, before) == "out":
                add(item["key"], product["key"], item["qty"])
    else:
        for l in lines:
            if l["stock"] == "out":
                add(l["key"], l["productKey"], l["qty"])
    return out


def _n(value: float) -> str:
    return f"{value:,.3f}".rstrip("0").rstrip(".")


def changes_since_dispatch(c: dict) -> list[str]:
    """Where the register now differs from what was packed and sent, in words. Stock follows what was packed."""
    if _gone_by(c) != "store":
        return []
    packed = _packed(c)
    out = []
    for l in c["lines"]:
        item = packed.pop(l["key"], None)
        sent = item["qty"] if item else 0
        if l["qty"] is None:
            out.append(f"{l['model']}: the register's quantity isn't clear any more. {_n(sent)} went out.")
        elif abs(l["qty"] - sent) > SLACK:
            out.append(f"{l['model']}: the register now says {_n(l['qty'])}, but {_n(sent)} went out.")
    out += [f"{p.get('model') or key}: {_n(p['qty'])} went out, but it isn't on the register's challan any more." for key, p in packed.items()]
    return out


def _identity_of(c: dict) -> str:
    return f"{re.sub(r'\s+', '', c['number'].upper())}|{c['date']}"


HEADER = ("number", "date", "company", "status", "statusKind", "salesPerson")


def _header_of(c: dict) -> dict:
    return {k: c[k] for k in HEADER}


def _same(a: dict, header: dict, lines: list[dict]) -> bool:
    return _header_of(a) == header and a["lines"] == lines


def _was_trial(c: dict | None) -> bool:
    return bool(c) and (c.get("wasTrial") is True or c["statusKind"] == "trial")


def _trial_mark(parsed: dict, before: dict | None) -> dict:
    """Remembered for good, to tell goods that came back from a trial from a challan returning somebody's material."""
    return {"wasTrial": True} if parsed["statusKind"] == "trial" or _was_trial(before) else {}


def came_back(c: dict) -> bool:
    """It went out for trial, and the register now says it was returned."""
    return c["statusKind"] == "returned" and _was_trial(c)


def _settle(db, session, team_id: ObjectId, id: ObjectId, wanted: dict[tuple[str, str], float], at: dict, party: str, day: str, event: ObjectId, kind: str | None) -> bool:
    """Moves stock by the difference between what a challan should have taken out and what the ledger says it took."""
    taken: dict[tuple[str, str], float] = {}
    for g in db.stock_moves.aggregate(
        [{"$match": {"teamId": team_id, "source.challanId": id}}, {"$group": {"_id": {"line": "$source.lineKey", "product": "$productKey"}, "qty": {"$sum": "$qty"}}}],
        session=session,
    ):
        taken[(g["_id"]["line"], g["_id"]["product"])] = -g["qty"]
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
                "sourceKey": f"challan:{id}:{line_key}:{product_key}:{event}",
                "source": {"challanId": id, "lineKey": line_key},
                "party": party,
                "at": at,
                "day": day,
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
    return moved


def apply_challan(db, session, actor: Actor, at: dict, parsed: dict, import_id: ObjectId, from_upload: bool = True, kind: str | None = None) -> str:
    """
    Saves one challan and brings stock in line with it. Runs inside a transaction. Returns added,
    changed or unchanged. A dispatch passes from_upload=False, so the challan still shows its last
    upload, and may name the kind of stock move (an undone dispatch).
    """
    team_id = actor.team_id
    identity = _identity_of(parsed)
    existing = db.challans.find_one({"teamId": team_id, "identity": identity}, session=session)
    id = existing["_id"] if existing else ObjectId()
    keys = [l["key"] for l in parsed["lines"]] + (list(_packed(existing)) if existing else [])
    products = _products_by_key(list(db.products.find({"teamId": team_id, "codes": {"$in": keys}}, {"key": 1, "codes": 1, "firstReceivedAt": 1}, session=session)))
    lines = _lines_of(parsed, products, existing)
    moved = _settle(db, session, team_id, id, _taken_by(parsed, lines, products, existing), at, parsed["company"], parsed["date"], import_id, kind)

    header = _header_of(parsed)
    if existing and not moved and _same(existing, header, lines):
        return "unchanged"
    if not from_upload:
        db.challans.update_one({"_id": id}, {"$set": {"lines": lines}}, session=session)
        return "changed"
    db.challans.update_one(
        {"teamId": team_id, "identity": identity},
        {
            "$set": {**header, **_trial_mark(parsed, existing), "lines": lines, "importId": import_id, "updated": at},
            "$setOnInsert": {"_id": id, "teamId": team_id, "identity": identity, "created": at},
        },
        upsert=True,
        session=session,
    )
    return "changed" if existing else "added"


def remove_challan(db, actor: Actor, id: ObjectId) -> None:
    """
    For the owner: takes out a challan that shouldn't be here, such as one typed with a wrong date
    and then corrected, which the register then adds a second time. Units it took out go back in.
    """
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can remove a challan.")
    at = stamp(actor)

    def work(session) -> None:
        c = db.challans.find_one_and_delete({"_id": id, "teamId": actor.team_id}, session=session)
        if not c:
            raise not_found("This challan isn't in Stockroom.")
        if _gone_by(c) == "store":
            raise conflict("This challan's goods were packed and sent. Undo the dispatch first, then remove it.")
        _settle(db, session, actor.team_id, id, {}, at, c["company"], c["date"], ObjectId(), "challan_removed")
        # Its number stays in the history of the products it moved.
        db.stock_moves.update_many({"teamId": actor.team_id, "source.challanId": id}, {"$set": {"source.number": c["number"]}}, session=session)
        db.dispatches.delete_one({"teamId": actor.team_id, "challanId": id}, session=session)

    db.transaction(work)


def remember_what_was_packed(db) -> int:
    """
    Once, for challans dispatched before the packed quantities were kept on them: copies them over
    from the packing, and works their lines out again by today's rules. Challans still waiting that
    were judged by their date are worked out again too.
    """
    fixed = 0
    for c in list(db.challans.find({"dispatch.by": {"$ne": "register"}, "dispatch.status": {"$ne": "confirmed"}, "lines.stock": "before-stock"})):
        by = c["updated"]
        actor = Actor(user_id=by["userId"], team_id=c["teamId"], name=by["name"], role="member")
        db.transaction(lambda session, c=c, by=by, actor=actor: apply_challan(db, session, actor, by, parsed_of(c), ObjectId(), from_upload=False))
        fixed += 1
    for c in list(db.challans.find({"dispatch.status": "confirmed", "dispatch.packed": {"$exists": False}})):

        def work(session, id=c["_id"], team_id=c["teamId"]) -> None:
            fresh = db.challans.find_one({"_id": id}, session=session)
            d = db.dispatches.find_one({"teamId": team_id, "challanId": id}, session=session)
            if not fresh or not d or (fresh.get("dispatch") or {}).get("status") != "confirmed":
                return
            db.challans.update_one({"_id": id}, {"$set": {"dispatch.packed": packed_list(fresh, d)}}, session=session)
            by = fresh["dispatch"]["at"]
            actor = Actor(user_id=by["userId"], team_id=team_id, name=by["name"], role="member")
            apply_challan(db, session, actor, by, parsed_of(fresh), ObjectId(), from_upload=False)

        db.transaction(work)
        fixed += 1
    return fixed


def packed_list(c: dict, dispatch: dict) -> list[dict]:
    """[{key, model, qty}]: everything in the boxes, added up by product."""
    model = {l["key"]: l["model"] for l in c["lines"]}
    out: dict[str, dict] = {}
    for photo in dispatch["photos"]:
        for box in photo["boxes"]:
            for item in box["items"]:
                row = out.setdefault(item["key"], {"key": item["key"], "model": item.get("model") or model.get(item["key"], item["key"]), "qty": 0})
                row["qty"] = round_qty(row["qty"] + item["qty"])
    return list(out.values())


def import_register(db, actor: Actor, data: bytes, file_name: str) -> dict:
    """
    Reads an uploaded register and brings challans and stock in line with it. Challans not in the
    file are left as they are, so uploading only this month's rows is fine too.
    """
    rows = read_register(data)
    parsed = parse_register(rows)
    if not parsed["challans"]:
        raise invalid(parsed["problems"][0] if parsed["problems"] else "No challans were found in that file.")
    if rows[-1]["n"] >= MAX_ROWS:
        parsed["problems"].insert(0, f"Only the first {MAX_ROWS:,} rows were read. Upload one year at a time.")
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
    plain, new = [], []
    for challan in parsed["challans"]:
        before = by_identity.get(_identity_of(challan))
        lines = _lines_of(challan, known, before)
        if before and _same(before, _header_of(challan), lines):
            counts["unchanged"] += 1
            continue
        if not before:
            new.append(challan)
        touches_stock = _gone_by(before) != "" or any(l["stock"] == "out" for l in (before or {}).get("lines", []))
        if touches_stock:
            counts[db.transaction(lambda session, c=challan: apply_challan(db, session, actor, at, c, import_id))] += 1
            continue
        plain.append(
            UpdateOne(
                {"teamId": team_id, "identity": _identity_of(challan)},
                {
                    "$set": {**_header_of(challan), **_trial_mark(challan, before), "lines": lines, "importId": import_id, "updated": at},
                    "$setOnInsert": {"_id": ObjectId(), "teamId": team_id, "identity": _identity_of(challan), "created": at},
                },
                upsert=True,
            )
        )
        counts["changed" if before else "added"] += 1
    if plain:
        db.challans.bulk_write(plain, ordered=False)
    parsed["problems"] += _left_behind(db, team_id, new, parsed["challans"])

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
            # The file as sent, to look back at. Only the last few are kept (services/cleanup.py).
            "workbook": Binary(data),
        }
    )
    return {"challans": len(parsed["challans"]), **counts, "problems": parsed["problems"]}


def _left_behind(db, team_id: ObjectId, new: list[dict], uploaded: list[dict]) -> list[str]:
    """
    A challan whose date was corrected comes in as a new one, and the old one stays, waiting to be
    packed for ever. Points out such pairs: the same number a few weeks apart, the old one not in this file.
    """
    here = {_identity_of(c) for c in uploaded}
    numbers = {c["number"]: c for c in new}
    out = []
    for old in db.challans.find({"teamId": team_id, "number": {"$in": list(numbers)}}, {"number": 1, "date": 1, "identity": 1}):
        fresh = numbers[old["number"]]
        apart = abs((date.fromisoformat(old["date"]) - date.fromisoformat(fresh["date"])).days)
        if old["identity"] not in here and 0 < apart <= 60:
            out.append(f"Challan {old['number']} is new with the date {format_day(fresh['date'])}, and one dated {format_day(old['date'])} is still in Stockroom. If the date was corrected, open the old one and remove it.")
    return out[:20]


# ------------------------------------------------------------------- views


def _units_of(lines: list[dict], only: str | None = None) -> float:
    """Units on these lines, or only those with one effect on stock, where what was packed counts."""
    if not only:
        return round_qty(sum(l["qty"] for l in lines if l["qty"] is not None))
    return round_qty(sum(sent_qty(l) for l in lines if l["stock"] == only))


def sent_qty(l: dict) -> float:
    return l["sent"] if l.get("sent") is not None else l["qty"] or 0


def dispatch_state(c: dict) -> str:
    """register: went out on upload, before dispatch. waiting, packing or dispatched otherwise."""
    d = c.get("dispatch")
    if not d:
        return "waiting"
    if d.get("by") == "register":
        return "register"
    return "dispatched" if d.get("status") == "confirmed" else "packing"


# What a row of the challan list needs: it opens often, so the rest stays in the database.
LISTED = dict.fromkeys(
    ("number", "date", "company", "status", "statusKind", "salesPerson", "wasTrial", "dispatch", "lines.key", "lines.model", "lines.qty", "lines.sent", "lines.stock"), 1
)


def list_challans(db, actor: Actor) -> dict:
    newest = [("date", -1), ("_id", -1)]
    challans = list(db.challans.find({"teamId": actor.team_id}, LISTED).sort(newest).limit(SHOWN))
    if len(challans) == SHOWN:
        # However old they are, challans still to be packed are always listed.
        shown = {c["_id"] for c in challans}
        waiting = db.challans.find({"teamId": actor.team_id, "$or": [{"dispatch": {"$exists": False}}, {"dispatch.status": "packing"}]}, LISTED).sort(newest).limit(SHOWN)
        challans += [c for c in waiting if c["_id"] not in shown]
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
                "changed": bool(changes_since_dispatch(c)),
                "cameBack": came_back(c),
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
            "sent": l.get("sent"),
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
        "changes": changes_since_dispatch(c),
        "lines": [line_view(l) for l in c["lines"]],
    }


# ------------------------------------------------------------------ trials


def trial_list(db, actor: Actor) -> dict:
    """
    Everything out on trial, by customer, longest out first, so nothing is forgotten. A trial
    counts from the day it was dispatched, or the challan's date before dispatch existed.
    """
    today = date.fromisoformat(indian_day(now()))
    found = list(db.challans.find({"teamId": actor.team_id, "statusKind": "trial"}).sort([("date", 1), ("_id", 1)]).limit(2000))
    keys = {l["productKey"] for c in found for l in c["lines"] if l.get("productKey")}
    names = {p["key"]: p["name"] for p in db.products.find({"teamId": actor.team_id, "key": {"$in": list(keys)}}, {"key": 1, "name": 1})}
    customers: dict[str, dict] = {}
    for c in found:
        state = dispatch_state(c)
        dispatched_at = (c.get("dispatch") or {}).get("at") if state == "dispatched" else None
        since = indian_day(dispatched_at["at"]) if dispatched_at else c["date"]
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
