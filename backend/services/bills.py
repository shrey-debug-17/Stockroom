"""
The company's own bills, uploaded as PDF. Each unit on a bill is used once, in one of two ways:

  trial   the customer kept goods that were out on trial. The bill closes that trial, and no stock
          moves: the goods left when the trial went out.
  direct  the customer bought straight from the store. The goods are photographed, the phone reads
          their labels, and what is on the photos is held against the bill. Confirming takes exactly
          that out of stock. A bill can go out in several parts.

`kind` says which of the two its page is doing now. A bill can also be both: it closes a trial, and
what else is on it leaves the store. One bill is here once, by its file and by its number in a
financial year, so nothing on it can be sent or closed twice.

In the "bills" collection:
  {kind, status: unread|check|ready|discarded, version, fileId, sha256, identity, number, date, customer, seller,
   lines: [{id, code, description, qty, printed, serials, productKey, chosen}],
   challanId, uses: [{challanId, number, saleId, items: [{line, key, qty}], at}],          (trial)
   packing: {started, photos: [{id, fileId, state, items, unknown, unread, counted, by}]}, (direct)
   sent: [{id, at, items: [{line, qty}], photos, undone?}]}                                (direct)
"""

import hashlib
import logging

from bson import ObjectId
from bson.regex import Regex

from ..core import Actor, AppError, conflict, indian_day, invalid, not_found, now, stamp, stamp_view
from ..db import is_duplicate_key
from ..rules.bill import codes_in, is_certain, match_trial, one_line_each, product_for, read_bill
from ..rules.dates import format_day
from ..rules.identify import gtins, identify
from ..rules.js import re
from ..rules.pdf_text import has_text, pdf_with_places
from ..rules.quantity import round_qty
from ..rules.reconcile import allocate, loose_code
from ..rules.supplier import supplier_key
from ..rules.trial import OPEN, same_company
from .challans import apply_challan, parsed_of, to_bill
from .files import FileStore, save_file, sniff
from .trials import find_challan

log = logging.getLogger("stockroom")

SLACK = 1e-6
MAX_PHOTOS = 40
SHOWN = 300


def _n(value: float) -> str:
    return f"{value:,.3f}".rstrip("0").rstrip(".")


def _name(line: dict) -> str:
    return line["code"] or line["description"]


def find_bill(db, actor: Actor, id: ObjectId, session=None) -> dict:
    b = db.bills.find_one({"_id": id, "teamId": actor.team_id, "status": {"$ne": "discarded"}}, session=session)
    if not b:
        raise not_found("This bill isn't in Stockroom.")
    return b


def _identity(number: str, day: str | None) -> str | None:
    """A bill's number within its financial year (April to March), or None while either isn't known."""
    folded = re.sub(r"[^\p{L}\p{N}]", "", number.upper())
    if not folded or not day:
        return None
    year = int(day[:4]) - (int(day[5:7]) < 4)
    return f"{folded}|{year}"


# ----------------------------------------------------------------- products


def _products(db, team_id: ObjectId, session=None) -> list[dict]:
    fields = {"key": 1, "code": 1, "name": 1, "codes": 1, "onHand": 1, "unitsPerBox": 1, "firstReceivedAt": 1, "supplier": 1}
    return list(db.products.find({"teamId": team_id}, fields, session=session))


def _with_products(lines: list[dict], products: list[dict]) -> list[dict]:
    """Each line with the product in stock it sells. What a person chose stays."""
    known = {p["key"] for p in products}
    out = []
    for l in lines:
        if not l.get("chosen") or (l["productKey"] and l["productKey"] not in known):
            found = product_for(l, products)
            l = {**l, "productKey": found["key"] if found else None, "chosen": False}
        out.append(l)
    return out


# ------------------------------------------------------------------- upload


def add_bill(db, store: FileStore, actor: Actor, data: bytes, name: str, challan_id: ObjectId | None) -> dict:
    """
    Takes in a bill's PDF, for a trial or to be dispatched, and reads it: {id, existing}. The same bill
    again, or a fresh print of it, is the one already here.
    """
    if challan_id:
        c = find_challan(db, None, actor, challan_id)
        _check_trial(c)
    if sniff(data) != "application/pdf":
        raise invalid("Upload the bill as a PDF. In Tally: open the bill, press Alt+E (Export) and choose PDF.")
    sha256 = hashlib.sha256(data).hexdigest()
    same = db.bills.find_one({"teamId": actor.team_id, "sha256": sha256, "status": {"$ne": "discarded"}})
    if same:
        return _already_here(db, actor, same, challan_id)
    try:
        text, heading, pages = pdf_with_places(data)
    except Exception as error:  # noqa: BLE001
        if "password" in str(error).lower():
            raise invalid("This PDF is locked with a password. Save it without one and upload that.") from error
        raise invalid("This PDF couldn't be opened. Save the bill as PDF again and upload that.") from error
    found = read_bill({"full": text, "heading": heading}, pages) if has_text(text) else None
    # When every value was read and the quantities add up to the bill's own total, nobody has to check it first.
    ready = found is not None and is_certain(found)
    identity = _identity(found["number"], found["date"]) if ready else None
    same = db.bills.find_one({"teamId": actor.team_id, "identity": identity}) if identity else None
    if same and _what(same["lines"]) == _what(found["lines"]):
        return _already_here(db, actor, same, challan_id)
    if same:
        # The number of another bill, with other goods: misread, or a corrected copy. A person has to say.
        ready, identity = False, None

    file = save_file(db, store, actor, data, name)
    at = stamp(actor)
    bill = {
        "_id": ObjectId(),
        "teamId": actor.team_id,
        "kind": "trial" if challan_id else "direct",
        "status": "unread",
        "version": 1,
        "fileId": ObjectId(file["id"]),
        "sha256": sha256,
        "number": "",
        "date": None,
        "customer": "",
        "seller": "",
        "lines": [],
        "reading": None,
        "challanId": challan_id,
        "uses": [],
        "packing": None,
        "sent": [],
        "created": at,
        "updatedAt": at["at"],
        "history": [],
        **(_as_read(db, actor, found, ready) if found else {}),
        **({"identity": identity} if identity else {}),
    }
    try:
        db.bills.insert_one(bill)
    except Exception as error:
        store.remove(db.files.find_one_and_update({"_id": bill["fileId"]}, {"$set": {"removedAt": now()}})["storageKey"])
        if not is_duplicate_key(error):
            raise
        # Two people uploaded the same bill at the same moment.
        return _already_here(db, actor, db.bills.find_one({"teamId": actor.team_id, "identity": identity}), challan_id)
    return {"id": str(bill["_id"]), "existing": False}


def _what(lines: list[dict]) -> list[tuple]:
    return sorted((loose_code(l["code"] or l["description"]), l["qty"] or 0) for l in lines)


def _as_read(db, actor: Actor, found: dict, ready: bool) -> dict:
    lines = [{"id": ObjectId(), **{k: l[k] for k in ("code", "description", "qty", "printed", "serials")}, "productKey": None, "chosen": False} for l in found["lines"]]
    return {
        "status": "ready" if ready else "check",
        **{k: found[k] for k in ("number", "date", "customer", "seller")},
        "lines": _with_products(lines, _products(db, actor.team_id)),
        "reading": {"total": found["total"]},
    }


def _already_here(db, actor: Actor, bill: dict, challan_id: ObjectId | None) -> dict:
    if challan_id and bill["kind"] == "direct":
        move_to_trial(db, actor, bill["_id"], challan_id)
    return {"id": str(bill["_id"]), "existing": True}


def read_scanned(db, actor: Actor, id: ObjectId, text: dict) -> None:
    """A scanned bill has no text of its own, so the phone reads it and sends the words."""
    b = find_bill(db, actor, id)
    if b["status"] != "unread":
        return  # another phone was quicker, or somebody has typed it in
    # Words read from a picture are always checked by a person, however well they add up.
    fields = _as_read(db, actor, read_bill(text), False)
    result = db.bills.update_one({"_id": id, "status": "unread", "version": b["version"]}, {"$set": {**fields, "updatedAt": now()}, "$inc": {"version": 1}})
    if result.matched_count == 0:
        raise _stale()


def _stale() -> AppError:
    return conflict("Someone else changed this bill a moment ago. Reload the page to see it as it is now.")


def _in_use(b: dict) -> bool:
    return bool(b["uses"]) or any(not s.get("undone") for s in b["sent"])


def save_bill(db, actor: Actor, data: dict) -> None:
    """
    A person checked what was read: {id, version, number, date, customer, lines: [{id?, code, description,
    qty, productKey, chosen}]}. The bill is then ready for its goods, or to close a trial.
    """
    b = find_bill(db, actor, data["id"])
    if b["version"] != data["version"]:
        raise _stale()
    if _in_use(b):
        raise conflict("Goods have already gone out on this bill, so it can't be changed. The owner can undo that first.")
    missing = [m for m in (not data["number"] and "the bill's number", not data["date"] and "its date", not data["lines"] and "at least one product") if m]
    if missing:
        raise invalid(f"Add {', '.join(missing)}.")
    before = {str(l["id"]): l for l in b["lines"]}
    lines = []
    for n, l in enumerate(data["lines"], start=1):
        if not l["code"] and not l["description"]:
            raise invalid(f"Line {n} needs a product.")
        if not l["qty"] or l["qty"] <= 0:
            raise invalid(f"Line {n} needs a quantity above zero.")
        old = before.get(str(l.get("id")))
        lines.append(
            {
                "id": old["id"] if old else ObjectId(),
                "code": l["code"],
                "description": l["description"],
                "qty": round_qty(l["qty"]),
                "printed": None,
                "serials": old["serials"] if old else [],
                "productKey": l["productKey"] if l["chosen"] else None,
                "chosen": l["chosen"],
            }
        )
    if len({l["id"] for l in lines}) != len(lines):
        raise invalid("The same line was sent twice. Reload the bill and try again.")
    lines = one_line_each(lines)
    kept = {str(l["id"]) for l in lines}
    fields = {
        "status": "ready", "number": data["number"], "date": data["date"], "customer": data["customer"],
        "identity": _identity(data["number"], data["date"]), "lines": _with_products(lines, _products(db, actor.team_id)), "updatedAt": now(),
    }
    if b.get("packing"):
        # A photo's count for a line that was taken off the bill no longer belongs to anything.
        photos = [{**p, "items": [i for i in p["items"] if str(i["line"]) in kept]} for p in b["packing"]["photos"]]
        fields["packing"] = {**b["packing"], "photos": photos}
    try:
        result = db.bills.update_one(
            {"_id": b["_id"], "version": b["version"], "status": {"$ne": "discarded"}},
            {"$set": fields, "$inc": {"version": 1}, "$push": {"history": {"what": "checked", **stamp(actor)}}},
        )
    except Exception as error:
        if is_duplicate_key(error):
            raise conflict(f"Bill {data['number']} is already here, and a bill's goods can only go out once. Open that one instead. If this is a corrected copy, delete the other one first.") from error
        raise
    if result.matched_count == 0:
        raise _stale()


def discard_bill(db, store: FileStore, actor: Actor, id: ObjectId) -> None:
    """Takes a bill out that nothing has gone out on, with its PDF."""
    b = find_bill(db, actor, id)
    result = db.bills.update_one(
        {"_id": id, "teamId": actor.team_id, "version": b["version"], "status": {"$ne": "discarded"}, "uses": [], "sent": {"$not": {"$elemMatch": {"undone": {"$exists": False}}}}},
        {"$set": {"status": "discarded", "updatedAt": now()}, "$unset": {"identity": ""}, "$inc": {"version": 1}, "$push": {"history": {"what": "deleted", **stamp(actor)}}},
    )
    if result.matched_count == 0:
        raise conflict("Goods have gone out on this bill, or it was changed a moment ago. Undo that first, or reload the page.")
    file = db.files.find_one_and_update({"_id": b["fileId"], "teamId": actor.team_id, "removedAt": {"$exists": False}}, {"$set": {"removedAt": now()}})
    if file:
        store.remove(file["storageKey"])


# ----------------------------------------------------------- closing a trial


def _check_trial(c: dict) -> None:
    if not c.get("trial"):
        raise conflict("This challan isn't a trial, so there's nothing on it to bill.")
    if c["trial"]["state"] == "to-pack":
        raise conflict("These goods haven't left the store yet: the dispatch isn't confirmed. If they did leave, the owner can mark the challan as already sent.")


def move_to_trial(db, actor: Actor, id: ObjectId, challan_id: ObjectId) -> None:
    """These goods went out on trial before, so the bill closes that trial instead of being dispatched."""
    _check_trial(find_challan(db, None, actor, challan_id))
    b = find_bill(db, actor, id)
    done = next((s for s in b["sent"] if not s.get("undone")), None)
    if done and not any(left > 0 for left in _left(b).values()):
        raise conflict(f"Everything on bill {b['number']} was already dispatched on its own, on {format_day(indian_day(done['at']['at']))}, and left stock then. If those are the goods on trial, the owner has to undo that dispatch first.")
    _change_kind(db, b, {"kind": "trial", "challanId": challan_id, "packing": None})


def dispatch_rest(db, actor: Actor, id: ObjectId) -> None:
    """What this bill hasn't closed a trial with wasn't on trial: it leaves the store now, on the bill itself."""
    b = find_bill(db, actor, id)
    if b["kind"] == "direct":
        return
    if b["lines"] and not any(left > 0 for left in _left(b).values()):
        raise conflict("Everything on this bill has closed a trial, so nothing on it is left to dispatch.")
    _change_kind(db, b, {"kind": "direct", "challanId": None})


def _change_kind(db, b: dict, fields: dict) -> None:
    result = db.bills.update_one({"_id": b["_id"], "version": b["version"]}, {"$set": {**fields, "updatedAt": now()}, "$inc": {"version": 1}})
    if result.matched_count == 0:
        raise _stale()


def _left(b: dict) -> dict[str, float]:
    """Units of each line that haven't been used: neither to close a trial, nor sent on the bill itself."""
    used, sent = _used(b), _sent(b)
    return {id: round_qty(max((l["qty"] or 0) - used.get(id, 0) - sent.get(id, 0), 0)) for id, l in ((str(l["id"]), l) for l in b["lines"])}


def _used(b: dict) -> dict[str, float]:
    """Units of each line that already closed a trial."""
    out: dict[str, float] = {}
    for use in b["uses"]:
        for i in use["items"]:
            out[str(i["line"])] = round_qty(out.get(str(i["line"]), 0) + i["qty"])
    return out


def close_trial(db, actor: Actor, id: ObjectId, version: int, challan_id: ObjectId, items: list[dict]) -> None:
    """
    The customer keeps these goods: {key, line, qty} each names a product of the trial, the line of the
    bill that sells it, and how many. They leave the trial as sold. Stock doesn't move, since they
    left it when the trial went out.
    """
    wanted = [{**i, "qty": round_qty(i["qty"])} for i in items if i["qty"] > 0]
    if not wanted:
        raise invalid("Enter how many of the goods are sold.")
    if len({i["key"] for i in wanted}) != len(wanted):
        raise invalid("The same product was sent twice. Reload the page and try again.")
    at = stamp(actor)

    def work(session) -> None:
        b = find_bill(db, actor, id, session)
        if b["version"] != version:
            raise _stale()
        if b["kind"] != "trial":
            raise conflict("This bill is being dispatched on its own, not for a trial.")
        if b["status"] != "ready":
            raise conflict("Check what was read from the bill first.")
        c = find_challan(db, session, actor, challan_id)
        _check_trial(c)
        goods = {l["key"]: l for l in c["lines"]}
        lines = {str(l["id"]): l for l in b["lines"]}
        left = _left(b)
        for i in wanted:
            product, line = goods.get(i["key"]), lines.get(str(i["line"]))
            if not product or not line:
                raise invalid("That product isn't on this trial, or not on this bill. Reload the page.")
            if i["qty"] > product["out"] + SLACK:
                raise conflict(f"Only {_n(product['out'])} of {product['model']} {'is' if product['out'] == 1 else 'are'} still out on this trial.")
            left[str(i["line"])] = round_qty(left[str(i["line"])] - i["qty"])
            if left[str(i["line"])] < -SLACK:
                raise conflict(f"The bill has {_n(line['qty'])} of {_name(line)}, and more than that would be used.")
        sale = {"id": ObjectId(), "billId": b["_id"], "number": b["number"], "items": [{"key": i["key"], "qty": i["qty"]} for i in wanted], "at": at}
        use = {"challanId": c["_id"], "number": c["number"], "saleId": sale["id"], "items": [{"line": i["line"], "key": i["key"], "qty": i["qty"]} for i in wanted], "at": at}
        db.bills.update_one({"_id": b["_id"]}, {"$push": {"uses": use}, "$set": {"updatedAt": at["at"]}, "$inc": {"version": 1}}, session=session)
        db.challans.update_one({"_id": c["_id"]}, {"$push": {"sales": sale}}, session=session)
        apply_challan(db, session, actor, at, parsed_of(c), ObjectId(), from_upload=False)

    db.transaction(work)


def undo_sale(db, actor: Actor, challan_id: ObjectId, sale_id: ObjectId) -> None:
    """For the owner: these goods weren't sold after all, or the wrong bill was used. They are out on trial again."""
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can undo a sale.")
    at = stamp(actor)

    def work(session) -> None:
        c = find_challan(db, session, actor, challan_id)
        sale = next((s for s in c.get("sales", []) if s["id"] == sale_id), None)
        if not sale:
            raise conflict("That sale was already undone.")
        db.challans.update_one({"_id": challan_id}, {"$pull": {"sales": {"id": sale_id}}, "$push": {"undone": {**sale, "entry": "sale", "undone": at}}}, session=session)
        if sale["billId"]:
            db.bills.update_one({"_id": sale["billId"]}, {"$pull": {"uses": {"saleId": sale_id}}, "$inc": {"version": 1}, "$set": {"updatedAt": at["at"]}}, session=session)
        apply_challan(db, session, actor, at, parsed_of(c), ObjectId(), from_upload=False)

    db.transaction(work)


# ------------------------------------------------------------ sending a bill


def _sent(b: dict) -> dict[str, float]:
    out: dict[str, float] = {}
    for s in b["sent"]:
        if not s.get("undone"):
            for i in s["items"]:
                out[str(i["line"])] = round_qty(out.get(str(i["line"]), 0) + i["qty"])
    return out


def _found(b: dict, apart_from: ObjectId | None = None) -> dict[str, float]:
    """Units of each line on the photos of the dispatch being checked."""
    out: dict[str, float] = {}
    for p in (b.get("packing") or {}).get("photos", []):
        for i in p["items"] if p["id"] != apart_from else []:
            out[str(i["line"])] = round_qty(out.get(str(i["line"]), 0) + i["qty"])
    return out


def _check_open(b: dict) -> None:
    if b["kind"] != "direct":
        raise conflict("This bill closes a trial, so its goods have left already. There's nothing to dispatch.")
    if b["status"] != "ready":
        raise conflict("Check what was read from the bill first.")
    if not any(left > 0 for left in _left(b).values()):
        raise conflict("Everything on this bill has been dispatched.")


def add_photo(db, actor: Actor, id: ObjectId, file_id: ObjectId) -> str:
    b = find_bill(db, actor, id)
    _check_open(b)
    file = db.files.find_one({"_id": file_id, "teamId": actor.team_id, "removedAt": {"$exists": False}})
    if not file:
        raise not_found("The uploaded photo wasn't found. Take it again.")
    if not file["mime"].startswith("image/"):
        raise invalid("The goods have to be on a photo, not a PDF.")
    at = stamp(actor)
    photo_id = ObjectId()
    for _ in range(3):  # a dispatch confirmed on another phone at this very moment starts a new one here
        db.bills.update_one({"_id": id, "packing": None}, {"$set": {"packing": {"started": at, "photos": []}}})
        result = db.bills.update_one(
            {"_id": id, "status": "ready", "kind": "direct", "packing.started": {"$exists": True}, f"packing.photos.{MAX_PHOTOS - 1}": {"$exists": False}},
            {"$push": {"packing.photos": {"id": photo_id, "fileId": file["_id"], "state": "reading", "items": [], "unknown": [], "unread": 0, "spots": None, "by": at}}, "$set": {"updatedAt": at["at"]}},
        )
        if result.matched_count:
            return str(photo_id)
        _check_open(b := find_bill(db, actor, id))
        if len((b["packing"] or {"photos": []})["photos"]) >= MAX_PHOTOS:
            break
    raise conflict(f"One dispatch can hold {MAX_PHOTOS} photos at most. Confirm these as a part, and go on with the rest.")


def _change_photo(db, actor: Actor, id: ObjectId, photo_id: ObjectId, change: dict, only: dict | None = None) -> bool:
    result = db.bills.update_one(
        {"_id": id, "teamId": actor.team_id, "packing.photos": {"$elemMatch": {"id": photo_id, **(only or {})}}},
        {"$set": {**{f"packing.photos.$.{k}": v for k, v in change.items()}, "updatedAt": now()}},
    )
    return result.matched_count > 0


def read_photo(db, actor: Actor, id: ObjectId, photo_id: ObjectId, reading: dict) -> None:
    """What the phone read on a photo, matched to the products on the bill. Never over what a person entered."""
    b = find_bill(db, actor, id)
    products = _products(db, actor.team_id)
    goods = _goods(db, actor, {**b, "lines": _with_products(b["lines"], products)}, products)
    left, elsewhere = _left(b), _found(b, apart_from=photo_id)
    for g in goods:
        g["left"] = round_qty(sum(max(left[line] - elsewhere.get(line, 0), 0) for line in g["lines"]))
    own = {c for g in goods for c in g["codes"]}
    others = {c: p["code"] or p["name"] for p in products if not p["key"].startswith("name:") for c in p["codes"] if c not in own}
    counted = reading["boxesSeen"] or {}
    seen = identify({**reading, "boxes": counted.get("count", 0), "sure": counted.get("by") in ("model", "qr")}, goods, others)

    # Two lines of one product look the same on a photo: the first is filled up, then the next.
    lines_of = {g["id"]: g["lines"] for g in goods}
    items = []
    for i in seen["items"]:
        parts = allocate(i["qty"], [{"id": line, "pending": left[line] - elsewhere.get(line, 0)} for line in lines_of[i["id"]]])
        for part in parts:
            whole = len(parts) == 1
            items.append({"line": ObjectId(part["id"]), "qty": part["qty"], "boxes": i["boxes"] if whole else None, "perBox": i["perBox"] if whole else None, "perBoxFrom": i["perBoxFrom"]})
    unknown = [{**u, "like": ObjectId(u["like"]) if u["like"] else None} for u in seen["unknown"]]
    _change_photo(db, actor, id, photo_id, {"state": "read", "items": items, "unknown": unknown, "unread": seen["unread"], "counted": seen["counted"], "spots": reading["boxesSeen"]}, {"state": {"$in": ["reading", "read"]}})


def _barcodes(db, actor: Actor, keys: list[str]) -> dict[str, list[str]]:
    """{product: the product numbers in the barcodes that were read when it was received}."""
    if not keys:
        return {}
    moves = db.stock_moves.find({"teamId": actor.team_id, "productKey": {"$in": keys}, "kind": "received"}, {"productKey": 1, "source.receiptId": 1}).sort("_id", -1).limit(500)
    of = {m["source"]["receiptId"]: m["productKey"] for m in moves}
    out: dict[str, set[str]] = {}
    for r in db.receipts.find({"_id": {"$in": list(of)}, "barcode": {"$nin": ["", None]}}, {"barcode": 1}):
        out.setdefault(of[r["_id"]], set()).update(gtins(r["barcode"]))
    # A number read on several products tells nothing.
    shared = {n for key, own in out.items() for n in own if any(n in other for k, other in out.items() if k != key)}
    return {key: sorted(own - shared) for key, own in out.items()}


def _goods(db, actor: Actor, b: dict, products: list[dict]) -> list[dict]:
    """The bill's products as the photo reader needs them, each once: {id, lines, codes, barcodes, perBox}."""
    by_key = {p["key"]: p for p in products}
    barcodes = _barcodes(db, actor, [l["productKey"] for l in b["lines"] if l["productKey"]])
    out: dict[str, dict] = {}
    for l in b["lines"]:
        p = by_key.get(l["productKey"]) if l["productKey"] else None
        codes = codes_of_line(l, p)
        g = out.setdefault(
            p["key"] if p else f"line:{l['id']}",
            {"id": str(l["id"]), "lines": [], "codes": [], "barcodes": barcodes.get(p["key"], []) if p else [], "perBox": p["unitsPerBox"] if p else None},
        )
        g["lines"].append(str(l["id"]))
        g["codes"] += [c for c in codes if c not in g["codes"]]
    return list(out.values())


_RATING = re.compile(r"^(?:[\d.,/\-~x*+]++(?:[munpk]?(?:vac|vdc|va|v|ah|a|w|hz|mtr|mm|cm|m|gm|g|l|kg|hp|rpm|pcs|nos|no|nc|ohm|deg|core|ch|c|bar|psi|sq\W*mm|way|pole|pin|p|month|year)s?|k)?+)++$", re.I)
"""A size or a rating, such as "100-240VAC" or "2MTR": printed on the labels of any number of products."""


def codes_of_line(line: dict, product: dict | None) -> list[str]:
    """The folded codes a label of this product can carry."""
    out = [loose_code(line["code"])] if re.search(r"\d", line["code"]) else []
    out += [c for c in (product["codes"] if product and not product["key"].startswith("name:") else []) if c not in out]
    # Without a product in stock, its code may stand anywhere in its name: "OMRON E5CC-QX2ASM-800 CONTROLLER".
    for word in re.split(r"[\s,;()\[\]]+", f"{line['code']} {line['description']}") if not product else []:
        folded = loose_code(word)
        if len(folded) >= 6 and re.search(r"\d", word) and re.search(r"[A-Za-z]", word) and not _RATING.match(word) and folded not in out:
            out.append(folded)
    return [c for c in out if len(c) >= 4]


def set_photo(db, actor: Actor, id: ObjectId, photo_id: ObjectId, items: list[dict]) -> None:
    """What a person says is on the photo: [{line, qty}]. It replaces what was read."""
    b = find_bill(db, actor, id)
    lines = {str(l["id"]) for l in b["lines"]}
    totals: dict[str, float] = {}
    for i in items:
        if str(i["line"]) not in lines:
            raise invalid("That product isn't on this bill.")
        if i["qty"] > 0:
            totals[str(i["line"])] = round_qty(totals.get(str(i["line"]), 0) + i["qty"])
    old = next((p for p in (b.get("packing") or {}).get("photos", []) if p["id"] == photo_id), None)
    before = {str(i["line"]): i for i in old["items"]} if old else {}
    kept = [{**before[line], "qty": qty} if line in before and before[line]["qty"] == qty else {"line": ObjectId(line), "qty": qty, "boxes": None, "perBox": None, "perBoxFrom": "entered"} for line, qty in totals.items()]
    if not old or not _change_photo(db, actor, id, photo_id, {"state": "checked", "items": kept, "unknown": [], "unread": 0}):
        raise conflict("That photo was removed. Reload the page.")


def settle_label(db, actor: Actor, id: ObjectId, photo_id: ObjectId, read: str, line: ObjectId | None) -> None:
    """A person looked at a label that wasn't sure: it is this product of the bill, or (line=None) that box was taken out."""
    b = find_bill(db, actor, id)
    photo = next((p for p in (b.get("packing") or {}).get("photos", []) if p["id"] == photo_id), None)
    label = next((u for u in photo["unknown"] if u["read"] == read), None) if photo else None
    if not label:
        raise conflict("That label was already dealt with. Reload the page.")
    items = photo["items"]
    if line:
        if not any(l["id"] == line for l in b["lines"]):
            raise invalid("That product isn't on this bill.")
        same = next((i for i in items if i["line"] == line), None)
        more = {"line": line, "qty": round_qty(label["qty"] + (same["qty"] if same else 0)), "boxes": label["boxes"] + (same["boxes"] or 0) if same else label["boxes"], "perBox": None, "perBoxFrom": "entered"}
        items = [*(i for i in items if i is not same), more]
    unchanged = {"items": photo["items"], "unknown": photo["unknown"]}
    if not _change_photo(db, actor, id, photo_id, {"items": items, "unknown": [u for u in photo["unknown"] if u is not label]}, unchanged):
        raise conflict("Someone changed this photo a moment ago. Look at it again.")


def remove_photo(db, actor: Actor, id: ObjectId, photo_id: ObjectId) -> None:
    find_bill(db, actor, id)
    result = db.bills.update_one({"_id": id, "teamId": actor.team_id, "packing.photos.id": photo_id}, {"$pull": {"packing.photos": {"id": photo_id}}, "$set": {"updatedAt": now()}})
    if result.matched_count == 0:
        raise conflict("That photo was already removed.")


def _compare(b: dict) -> list[dict]:
    """
    Each product on the bill: how many it says, how many went out before (`sent` on the bill itself,
    `used` as goods on trial), how many are left to send, and how many are on the photos now.
    """
    sent, used, left_of, found = _sent(b), _used(b), _left(b), _found(b)
    rows = []
    for l in b["lines"]:
        id = str(l["id"])
        left, here = left_of[id], found.get(id, 0)
        state = "sent" if left == 0 and here == 0 else "over" if here > left + SLACK else "matched" if abs(here - left) <= SLACK else "short" if here > 0 else "missing"
        rows.append({"line": l, "sent": sent.get(id, 0), "used": used.get(id, 0), "left": left, "found": here, "state": state})
    return rows


def _problems(b: dict) -> list[str]:
    """Why what is on the photos can't go out yet. A part of the bill can; anything too many, or not on it, can't."""
    photos = (b.get("packing") or {}).get("photos", [])
    if not photos:
        return ["Photograph the goods going out."]
    out = []
    for n, p in enumerate(photos, start=1):
        if p["state"] == "reading":
            out.append(f"Photo {n} is still being read.")
        elif p["unknown"]:
            for u in p["unknown"]:
                close = next((_name(l) for l in b["lines"] if l["id"] == u["like"]), None)
                out.append(f"Photo {n} has a label that reads {u['read']}. The bill has {close}. Say whether it's that." if close else f"Photo {n} shows {u['read']}, which isn't on this bill. Take it out.")
        elif not p["items"] and p["state"] != "checked":
            out.append(f"No product was recognised on photo {n}. Enter what is on it, or remove it.")
        elif p["unread"]:
            out.append(f"{p['unread']} {'label' if p['unread'] == 1 else 'labels'} on photo {n} couldn't be read. Look at the boxes and say whether the quantities are right.")
    for r in _compare(b):
        if r["state"] == "over":
            allowed = f"only {_n(r['left'])} left to send" if r["sent"] or r["used"] else f"the bill says {_n(r['left'])}"
            out.append(f"{_name(r['line'])}: {_n(r['found'])} on the photos, and {allowed}. Take {_n(r['found'] - r['left'])} out.")
    if not out and not _found(b):
        out.append("Enter how many of each product are going out.")
    return out


def confirm(db, actor: Actor, id: ObjectId, items: list[dict], part: bool) -> None:
    """
    Sends what is on the photos: exactly `items`, as the person saw it, or nothing if it has changed since.
    Less than the whole bill only goes out when they say so (`part`).
    """
    at = stamp(actor)
    asked = {str(i["line"]): round_qty(i["qty"]) for i in items if i["qty"] > 0}

    def work(session) -> None:
        b = find_bill(db, actor, id, session)
        _check_open(b)
        problems = _problems(b)
        if problems:
            raise conflict(problems[0] if len(problems) == 1 else f"{problems[0]} And {len(problems) - 1} more to fix.")
        found = {line: qty for line, qty in _found(b).items() if qty > 0}
        if found != asked:
            raise conflict("Someone changed what is on the photos a moment ago. Check the list again, then confirm.")
        if not part and any(r["state"] in ("short", "missing") for r in _compare(b)):
            raise conflict("This is only a part of the bill. Confirm it as a part, or photograph the rest.")
        products = _products(db, actor.team_id, session)
        b["lines"] = _with_products(b["lines"], products)  # some may have been received since the bill was read
        entry = {"id": ObjectId(), "at": at, "items": [{"line": ObjectId(line), "qty": qty} for line, qty in found.items()], "photos": b["packing"]["photos"]}
        db.bills.update_one({"_id": id}, {"$push": {"sent": entry}, "$set": {"packing": None, "lines": b["lines"], "updatedAt": at["at"]}, "$inc": {"version": 1}}, session=session)
        take_out(db, session, b, entry, products)

    db.transaction(work)


def take_out(db, session, b: dict, entry: dict, products: list[dict]) -> None:
    """
    The goods of one dispatch leave stock, each line's as one entry in the ledger that can't be written
    twice. A product Stockroom wasn't counting yet when they left stays as it is.
    """
    lines = {str(l["id"]): l for l in b["lines"]}
    by_key = {p["key"]: p for p in products}
    for i in entry["items"]:
        product = by_key.get(lines[str(i["line"])]["productKey"] or "")
        if not product or entry["at"]["at"] < product["firstReceivedAt"]:
            continue
        _move(db, session, b, entry, i["line"], product["key"], -i["qty"], "bill_out", f"bill:{b['_id']}:{entry['id']}:{i['line']}", entry["at"])


def _move(db, session, b: dict, entry: dict, line: ObjectId, product_key: str, qty: float, kind: str, source_key: str, at: dict) -> None:
    db.stock_moves.insert_one(
        {
            "_id": ObjectId(), "teamId": b["teamId"], "productKey": product_key, "locationId": None, "qty": qty, "kind": kind, "sourceKey": source_key,
            "source": {"billId": b["_id"], "dispatchId": entry["id"], "line": line}, "party": b["customer"], "at": at, "day": b["date"],
        },
        session=session,
    )
    db.products.update_one({"teamId": b["teamId"], "key": product_key}, {"$inc": {"onHand": qty}}, session=session)
    db.stock.update_one(
        {"teamId": b["teamId"], "productKey": product_key, "locationId": None},
        {"$inc": {"onHand": qty}, "$setOnInsert": {"_id": ObjectId(), "firstReceivedAt": at["at"]}},
        upsert=True,
        session=session,
    )


def undo(db, actor: Actor, id: ObjectId, dispatch_id: ObjectId) -> None:
    """For the owner: a dispatch confirmed by mistake. Its goods go back into stock and its photos are open again to correct."""
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can undo a dispatch.")
    at = stamp(actor)

    def work(session) -> None:
        b = find_bill(db, actor, id, session)
        entry = next((s for s in b["sent"] if s["id"] == dispatch_id and not s.get("undone")), None)
        if not entry:
            raise conflict("That dispatch was already undone.")
        open_again = {"started": at, "photos": [*(b["packing"] or {"photos": []})["photos"], *({**p, "state": "checked"} for p in entry["photos"])][:MAX_PHOTOS]}
        db.bills.update_one(
            {"_id": id, "sent.id": dispatch_id}, {"$set": {"sent.$.undone": at, "sent.$.photos": [], "packing": open_again if b["kind"] == "direct" else None, "updatedAt": at["at"]}, "$inc": {"version": 1}}, session=session
        )
        for m in list(db.stock_moves.find({"teamId": actor.team_id, "source.dispatchId": dispatch_id, "kind": "bill_out"}, session=session)):
            _move(db, session, b, entry, m["source"]["line"], m["productKey"], -m["qty"], "bill_undone", f"{m['sourceKey']}:undone", at)

    db.transaction(work)


def replay(db, team_id: ObjectId) -> int:
    """Takes every dispatched bill's goods out again, when a team's stock is built anew from its records."""
    n = 0
    products = _products(db, team_id)
    for b in db.bills.find({"teamId": team_id, "sent.0": {"$exists": True}}):
        b["lines"] = _with_products(b["lines"], products)
        db.bills.update_one({"_id": b["_id"]}, {"$set": {"lines": b["lines"]}})
        for entry in b["sent"]:
            if not entry.get("undone"):
                db.transaction(lambda session, b=b, entry=entry: take_out(db, session, b, entry, products))
                n += 1
    return n


# ------------------------------------------------------------------- views


def state_of(b: dict) -> str:
    """unread, check, then how much of the bill is used: ready (none of it), part or done."""
    if b["status"] != "ready":
        return b["status"]
    if not any(left > 0 for left in _left(b).values()):
        return "done"
    return "part" if _in_use(b) else "ready"


def list_bills(db, actor: Actor, search: str) -> dict:
    """The bills dispatched on their own, those with something left to send first."""
    query: dict = {"teamId": actor.team_id, "kind": "direct", "status": {"$ne": "discarded"}}
    term = search.strip()
    if term:
        words = Regex(re.escape(term), "i")
        folded = loose_code(term)
        query["$or"] = [{"number": words}, {"customer": words}, {"lines.code": words}, {"lines.description": words}, *([{"lines.productKey": f"code:{folded}"}] if len(folded) >= 3 else [])]
    fields = {"number": 1, "date": 1, "customer": 1, "status": 1, "lines.id": 1, "lines.qty": 1, "lines.code": 1, "lines.description": 1, "sent.items": 1, "sent.undone": 1, "sent.at": 1, "uses.items": 1, "packing.started": 1, "created": 1}
    found = list(db.bills.find(query, fields).sort("_id", -1).limit(SHOWN + 1))
    rows = []
    for b in found[:SHOWN]:
        sent = [s for s in b["sent"] if not s.get("undone")]
        rows.append(
            {
                "id": str(b["_id"]),
                "number": b["number"],
                "date": b["date"],
                "customer": b["customer"],
                "state": state_of(b),
                "packing": bool(b.get("packing")),
                "products": len(b["lines"]),
                "units": round_qty(sum(l["qty"] or 0 for l in b["lines"])),
                "left": round_qty(sum(_left(b).values())),
                "names": [_name(l) for l in b["lines"]][:3],
                "added": stamp_view(b["created"]),
                "last": stamp_view(sent[-1]["at"]) if sent else None,
            }
        )
    rows.sort(key=lambda r: r["state"] == "done")
    return {"bills": rows, "more": len(found) > SHOWN}


def get_bill(db, actor: Actor, id: ObjectId, challan_id: ObjectId | None) -> dict:
    """A bill with everything its page shows. `challan_id` is the trial it's being used for."""
    b = find_bill(db, actor, id)
    found = _products(db, actor.team_id)
    b["lines"] = _with_products(b["lines"], found)
    products = {p["key"]: p for p in found}
    file = db.files.find_one({"_id": b["fileId"], "teamId": actor.team_id}, {"mime": 1, "originalName": 1, "removedAt": 1})
    photo_files = [p["fileId"] for s in [b.get("packing") or {"photos": []}, *b["sent"]] for p in s["photos"]]
    removed = {f["_id"] for f in db.files.find({"_id": {"$in": photo_files}, "removedAt": {"$exists": True}}, {"_id": 1})}
    names = {str(l["id"]): _name(l) for l in b["lines"]}
    problems = _problems(b) if b["kind"] == "direct" and b["status"] == "ready" else []
    rows = _compare(b)
    whole = b["kind"] == "direct" and b["status"] == "ready" and not problems
    going = b["kind"] == "direct" and state_of(b) in ("ready", "part")
    barcodes = _barcodes(db, actor, [l["productKey"] for l in b["lines"] if l["productKey"]]) if going else {}

    def photo(p: dict) -> dict:
        return {
            "id": str(p["id"]),
            "fileId": str(p["fileId"]),
            "removed": p["fileId"] in removed,
            "state": p["state"],
            "items": [{"line": str(i["line"]), "name": names.get(str(i["line"]), "?"), "qty": i["qty"], "boxes": i.get("boxes"), "perBox": i.get("perBox"), "perBoxFrom": i.get("perBoxFrom") or "entered"} for i in p["items"]],
            "unknown": [{"read": u["read"], "boxes": u["boxes"], "qty": u["qty"], "like": str(u["like"]) if u["like"] else None} for u in p["unknown"]],
            "unread": p["unread"],
            "counted": p.get("counted", False),
            "spots": p.get("spots"),
        }

    def line(r: dict) -> dict:
        l = r["line"]
        p = products.get(l["productKey"]) if l["productKey"] else None
        return {
            "id": str(l["id"]),
            "code": l["code"],
            "description": l["description"],
            "qty": l["qty"],
            "printed": l.get("printed"),
            "serials": l["serials"],
            "product": {"key": p["key"], "code": p["code"], "name": p["name"], "onHand": round_qty(p["onHand"])} if p else None,
            "chosen": l.get("chosen", False),
            "codes": codes_of_line(l, p),
            "barcodes": barcodes.get(l["productKey"], []),
            **{k: r[k] for k in ("sent", "used", "left", "found", "state")},
        }

    return {
        "id": str(b["_id"]),
        "kind": b["kind"],
        "status": b["status"],
        "state": state_of(b),
        "version": b["version"],
        "number": b["number"],
        "date": b["date"],
        "customer": b["customer"],
        "seller": b["seller"],
        "total": (b.get("reading") or {}).get("total"),
        "file": {"id": str(file["_id"]), "mime": file["mime"], "name": file["originalName"]} if file and not file.get("removedAt") else None,
        "locked": _in_use(b),
        "lines": [line(r) for r in rows],
        "photos": [photo(p) for p in (b.get("packing") or {}).get("photos", [])],
        "problems": problems,
        "ready": "" if not whole else "part" if any(r["state"] in ("short", "missing") for r in rows) else "all",
        "sent": [
            {
                "id": str(s["id"]),
                "at": stamp_view(s["at"]),
                "undone": stamp_view(s["undone"]) if s.get("undone") else None,
                "items": [{"line": str(i["line"]), "name": names.get(str(i["line"]), "?"), "qty": i["qty"]} for i in s["items"]],
                "photos": [photo(p) for p in s["photos"]],
            }
            for s in reversed(b["sent"])
        ],
        "added": stamp_view(b["created"]),
        "uses": _uses(b),
        "trial": _for_trial(db, actor, b, challan_id or b.get("challanId")) if b["kind"] == "trial" else None,
        "maybeOnTrial": _maybe_on_trial(db, actor, b) if b["kind"] == "direct" and state_of(b) != "done" else [],
        "notOurs": _not_ours(db, actor, b),
    }


def _for_trial(db, actor: Actor, b: dict, challan_id: ObjectId) -> dict | None:
    """The trial's goods beside the lines of the bill that sell them, with how many of each to close."""
    c = db.challans.find_one({"_id": challan_id, "teamId": actor.team_id})
    if not c or not c.get("trial"):
        return None
    left = _left(b)
    goods = [l for l in c["lines"] if l["out"] > 0]
    names = {p["key"]: p["name"] for p in db.products.find({"teamId": actor.team_id, "key": {"$in": [l["productKey"] for l in goods if l["productKey"]]}}, {"key": 1, "name": 1})}
    pairs = match_trial([l for l in b["lines"] if left[str(l["id"])] > 0], goods)
    rows = []
    for l in goods:
        pair = pairs.get(l["key"])
        rows.append(
            {
                "key": l["key"],
                "model": l["model"],
                "name": names.get(l["productKey"] or "", ""),
                "sent": l["sent"],
                "out": l["out"],
                "billed": to_bill(l),
                "line": pair["line"] if pair else None,
                "sure": bool(pair and pair["sure"]),
                "qty": min(l["out"], left[pair["line"]]) if pair else 0,
            }
        )
    return {
        "id": str(c["_id"]),
        "number": c["number"],
        "date": c["date"],
        "company": c["company"],
        "status": c["status"],
        "state": c["trial"]["state"],
        "sameCustomer": not b["customer"] or same_company(b["customer"], c["company"]) or same_company(b["customer"], _billed_to(c["status"])),
        "rows": rows,
    }


def _uses(b: dict) -> list[dict]:
    return [
        {"id": str(u["challanId"]), "number": u["number"], "at": stamp_view(u["at"]), "saleId": str(u["saleId"]), "units": round_qty(sum(i["qty"] for i in u["items"]))}
        for u in b["uses"]
    ]


def _billed_to(remark: str) -> str:
    """In "BILL DONE TO SUNRISE CONTROLS (8-6-26)", the company the goods were billed to: not always the one that had the trial."""
    m = re.search(r"\b(?:done|billed|made)\s+to\s+(.+?)\s*(?:\(|$|\d)", remark, re.I)
    return m[1] if m else ""


def _maybe_on_trial(db, actor: Actor, b: dict) -> list[dict]:
    """
    Trials still out that these goods may be: the same customer, and a product on the bill. Dispatching
    the bill as well would take them out of stock a second time.
    """
    left = _left(b)
    lines = [l for l in b["lines"] if left[str(l["id"])] > 0]
    keys = [l["productKey"] for l in lines if l["productKey"]]
    found = db.challans.find({"teamId": actor.team_id, "trial.state": {"$in": list(OPEN)}}, {"number": 1, "date": 1, "company": 1, "status": 1, "lines.key": 1, "lines.model": 1, "lines.productKey": 1, "lines.out": 1})
    out = []
    for c in found:
        if not (same_company(c["company"], b["customer"]) or same_company(_billed_to(c["status"]), b["customer"])):
            continue
        both = [l for l in c["lines"] if l["out"] > 0 and (l["productKey"] in keys if l["productKey"] else any(codes_in(x["code"], x["description"], [l["key"]]) for x in lines))]
        if both:
            out.append({"id": str(c["_id"]), "number": c["number"], "date": c["date"], "company": c["company"], "goods": [f"{_n(l['out'])} × {l['model']}" for l in both][:6]})
    return out[:5]


def _not_ours(db, actor: Actor, b: dict) -> str:
    """A supplier's invoice uploaded here by mistake would take goods out that have just come in. Names that supplier."""
    if not b["seller"] or b["uses"] or b["sent"]:
        return ""
    key = supplier_key(b["seller"])
    return b["seller"] if db.invoices.find_one({"teamId": actor.team_id, "status": "confirmed", "supplier": {"$in": [s for s in db.invoices.distinct("supplier", {"teamId": actor.team_id, "status": "confirmed"}) if supplier_key(s) == key]}}, {"_id": 1}) else ""
