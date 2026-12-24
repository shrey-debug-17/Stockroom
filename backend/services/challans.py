"""
Delivery challans, from the register finance keeps in Excel, and what became of their goods.

The STATUS column says which of three things a challan is (rules/remark.py):
  trial  the goods go out for a customer to try. The store packs them (services/dispatch.py), and
         when that is confirmed they leave stock and are out on trial.
  rts    return to store: they came back, so they go back into stock.
  bill   bill done: the customer has bought them. They left when the trial went out, so nothing is
         taken out again. The bill is uploaded against the trial, which closes it (services/bills.py).
When a remark isn't plain, the challan waits and nothing is done with it until a person chooses.
"Other" is only ever chosen: goods used in a panel, say, or somebody's own material going back.

A challan that Stockroom first hears of when it is already billed or returned has left the store
without being packed here. Its goods are taken out once, then, and put back if they were returned.

Stock moves only for products Stockroom was already counting when the goods moved. Goods sent before
a product's first receipt came from stock it never counted, so taking them out would make it wrong.

The whole register can be uploaded again at any time: each challan is matched by its number and
date and only what changed is applied. Every quantity is worked out again from the records each
time (_work_out), and stock is then moved by the difference to what the ledger says (_settle), so
nothing is ever taken out or put back twice.

On a challan:
  kinds    [{remark, kind, how: read|chosen|same, goods?, note?, of?, by?}], one for each remark on it
  kind     what it is taken for: trial, rts, bill, other or mixed. "" while a person has to choose
  ask      a remark on it isn't plain
  lines    [{key, model, qty, serials, rows, note, said?, productKey, stock, split, sent, back, sold, out, took, put}]
  dispatch how the goods left: packed and confirmed in the store, marked by the owner, or on the register's word
  returns  [{id, how: person|register|challan, items: [{key, qty}], at, seen, note?, from?, number?}]
  sales    [{id, billId, number, items: [{key, qty}], at}]
  trial    {state, sent, back, sold, out, toBill, since, unclear}, added up for the lists
"""

import io
import zipfile
from datetime import date

from bson import Binary, ObjectId
from bson.regex import Regex
from pymongo import UpdateOne

from ..core import Actor, AppError, conflict, indian_day, invalid, not_found, now, stamp, stamp_view
from ..rules.challan_sheet import parse_csv, parse_register, status_kind
from ..rules.dates import format_day
from ..rules.js import re
from ..rules.quantity import round_qty
from ..rules.remark import fold_remark, number_key, read_remark
from ..rules.supplier import supplier_key
from ..rules.trial import OPEN, Goods, add_up, goods_of, same_company, state_of
from .stock import BACK_AGAIN, logos_for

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


ON_ITS_WORD = ("remark", "stay", "document")
"""
Why a challan needs no packing when nobody packed or marked it, which follows its remark if that
changes: "remark" the goods have left (billed, returned or used), "stay" nothing leaves the store,
"document" it only records the return of another challan's goods.
"""


def _gone_by(challan: dict | None) -> str:
    """How its goods left: "store" (packed and confirmed there), "register" (on its word alone), or "" while they haven't."""
    d = (challan or {}).get("dispatch") or {}
    if d.get("by") == "register":
        return "" if d.get("because") in ("stay", "document") else "register"
    return "store" if d.get("status") == "confirmed" else ""


def _packed(challan: dict) -> dict[str, dict]:
    return {p["key"]: p for p in (challan.get("dispatch") or {}).get("packed", [])}


def _known(c: dict | None) -> str:
    """What a saved challan's goods are taken for, or "" while nothing says so yet."""
    if not c:
        return ""
    if "kind" in c:
        return c["kind"]
    # Saved before challans were told apart. If its goods had left, they stay gone until a person says what it was.
    return "" if not _gone_by(c) else "trial" if c["statusKind"] == "trial" else "other"


def parsed_of(c: dict) -> dict:
    """A saved challan as the register reader gives it, to apply it again."""
    return {
        "number": c["number"],
        "date": c["date"],
        "company": c["company"],
        "status": c["status"],
        "statusKind": status_kind(c["status"]),
        "salesPerson": c["salesPerson"],
        "lines": [
            {**{k: l[k] for k in ("key", "model", "qty", "serials", "rows", "note")}, **({"said": l["said"]} if l.get("said") else {})}
            for l in c["lines"]
            if not l.get("dropped")
        ],
    }


class Others:
    """The team's other challans, as far as one challan's remark needs them: a return can close a trial that has another number."""

    def __init__(self, db, team_id: ObjectId, also: frozenset[str] = frozenset()):
        self.db, self.team_id, self.also = db, team_id, also
        self._out: list[dict] | None = None
        self.notes: list[str] = []

    def by_number(self, number: str) -> list[dict]:
        return list(self.db.challans.find({"teamId": self.team_id, "identity": Regex(f"^{re.escape(number)}\\|")}, {"number": 1, "date": 1, "trial.state": 1}))

    def knows(self, number: str) -> bool:
        return number in self.also or bool(self.by_number(number))

    def out_with(self, company: str, keys: list[str], apart_from: ObjectId | None = None) -> list[dict]:
        """Trials still out with this customer that have one of these products on them, not yet billed, the oldest first."""
        if self._out is None:
            fields = {"number": 1, "date": 1, "company": 1, "lines.key": 1, "lines.out": 1, "lines.sold": 1, "lines.split": 1}
            self._out = list(self.db.challans.find({"teamId": self.team_id, "trial.state": {"$in": list(OPEN)}}, fields).sort([("date", 1), ("_id", 1)]))
        return [
            c
            for c in self._out
            if c["_id"] != apart_from and any(l["key"] in keys and l.get("out", 0) > to_bill(l) for l in c["lines"]) and same_company(c["company"], company)
        ]


def to_bill(line: dict) -> float:
    """The units of a line that the register says are billed and no bill was uploaded for."""
    return round_qty(min(line.get("out", 0), max((line.get("split") or {}).get("bill", 0) - line.get("sold", 0), 0)))


def _parts(parsed: dict, line: dict) -> list[dict]:
    """A line's quantity by the remarks it stands under: one, unless the challan's rows have different remarks."""
    return line.get("said") or [{"remark": parsed["status"], "qty": line["qty"]}]


def remarks_of(parsed: dict) -> dict[str, float | None]:
    """Each different remark on a challan with the units it is about, or None where a quantity isn't clear."""
    out: dict[str, float | None] = {}
    for line in parsed["lines"]:
        for part in _parts(parsed, line):
            remark, so_far = fold_remark(part["remark"]), out.get(fold_remark(part["remark"]), 0)
            out[remark] = None if part["qty"] is None or so_far is None else round_qty(so_far + part["qty"])
    return out


def _decide(parsed: dict, before: dict | None, others: Others) -> list[dict]:
    """What each remark means: as a person chose, as it reads, or None while neither says."""
    chosen = {k["remark"]: k for k in (before or {}).get("choices", [])}
    known, went = _known(before), _gone_by(before) != ""
    out = []
    for remark, qty in remarks_of(parsed).items():
        if remark in chosen:
            out.append(chosen[remark])
            continue
        if known and not re.search(r"\p{L}", remark):
            # An empty remark says nothing new about goods that are already known.
            out.append({"remark": remark, "kind": None, "how": "same"})
            continue
        said = read_remark(remark, qty, parsed["company"], others.knows)
        entry: dict = {"remark": remark, "kind": said.kind, "how": "read"}
        # A return that didn't go out itself can be the return of another challan's goods.
        if said.kind == "rts" and not went and (said.ref or not known):
            found = [c for c in others.by_number(said.ref) if c["_id"] != (before or {}).get("_id")] if said.ref else []
            still_out = [c for c in found if (c.get("trial") or {}).get("state") in OPEN]
            if len(found) == 1 or len(still_out) == 1:
                entry["of"] = (still_out or found)[0]["_id"]
            elif found or (not said.ref and others.out_with(parsed["company"], [l["key"] for l in parsed["lines"]], (before or {}).get("_id"))):
                entry["kind"] = None
        out.append(entry)
    return out


def _divide(parsed: dict, line: dict, kinds: dict[str, dict], was: dict | None, known: str) -> tuple[set[str], dict[str, float] | None]:
    """The kinds a line's remarks give it, and its quantity by kind, or None where the quantity isn't clear."""
    old = (was or {}).get("split")
    said: set[str] = set()
    split: dict[str, float] = {}
    clear = True
    for part in _parts(parsed, line):
        kind = kinds[fold_remark(part["remark"])]["kind"]
        if kind is None:
            if old:
                return set(old), old  # until somebody says what the new remark means, it stays as it was
            kind = known if known in ("trial", "other") else "trial"
        said.add(kind)
        if part["qty"] is None:
            clear = False
        else:
            split[kind] = round_qty(split.get(kind, 0) + part["qty"])
    return said, split if clear else None


def _was_counted(dispatch: dict, day: str, product: dict) -> bool:
    """
    Whether Stockroom was already counting this product when the challan's goods left. Goods packed
    here left when that was confirmed, maybe hours before the first units of it were received.
    """
    if dispatch.get("by") == "register":
        return day >= indian_day(product["firstReceivedAt"])
    return dispatch["at"]["at"] >= product["firstReceivedAt"]


def _units(events: list[dict], key: str) -> float:
    return round_qty(sum(i["qty"] for e in events for i in e["items"] if i["key"] == key))


def _work_out(parsed: dict, before: dict | None, products: dict[str, dict], at: dict, others: Others) -> dict:
    """
    Everything about a challan that follows from the register, the packing, the returns and the
    bills: {fields, dispatch, out, back}. `out` and `back` are the units that should have left stock
    and come back into it, by line and product. Changes nothing itself.
    """
    kinds = _decide(parsed, before, others)
    known = _known(before)
    ask = any(k["kind"] is None and k["how"] != "same" for k in kinds)
    returns, sales = (before or {}).get("returns", []), (before or {}).get("sales", [])
    dispatch = (before or {}).get("dispatch")
    header = _header_of(parsed)

    if ask and not known:
        lines = [{**l, "productKey": (products.get(l["key"]) or {}).get("key"), "stock": "choose"} for l in parsed["lines"]]
        fields = {**header, "lines": lines, "kinds": kinds, "kind": "", "ask": True, "trial": None, "returns": returns, "returnOf": None}
        return {"fields": fields, "dispatch": dispatch, "out": {}, "back": {}}

    was = {l["key"]: l for l in (before or {}).get("lines", [])}
    by_remark = {k["remark"]: k for k in kinds}
    divided = {l["key"]: _divide(parsed, l, by_remark, was.get(l["key"]), known) for l in parsed["lines"]}
    said: set[str] = set().union(*(d[0] for d in divided.values()))
    kind = next(iter(said)) if len(said) == 1 else "mixed"
    of = next((k["of"] for k in kinds if k.get("of")), None) if said == {"rts"} else None

    # What a person said became of "other" goods. Those of before challans were told apart had left.
    goods = {k.get("goods", "left") for k in kinds if k["kind"] == "other"}
    if "other" in said and not goods:
        goods = {"left"}
    if dispatch is None or dispatch.get("because") in ON_ITS_WORD:
        people = [r for r in returns if r["how"] != "register"]
        word = "document" if of else "remark" if said & {"rts", "bill"} or "left" in goods or people or sales else "stay" if goods == {"stay"} and kind == "other" else ""
        if not word:
            dispatch = None
        elif not dispatch or dispatch["because"] != word:
            dispatch = {"by": "register", "because": word, "at": at}
    gone = _gone_by({"dispatch": dispatch})
    packed = _packed({"dispatch": dispatch}) if gone == "store" else {}

    rows = [(l, *divided[l["key"]]) for l in parsed["lines"]]
    # Packed and sent, and no longer on the register's challan: still out there, like the rest of it.
    for key, item in packed.items():
        if key not in divided:
            line = {"key": key, "model": item["model"], "qty": None, "serials": [], "rows": [], "note": "", "dropped": True}
            rows.append((line, {kind} if kind != "mixed" else {"trial"}, None))

    recorded = [r for r in returns if r["how"] != "register"]
    figures: dict[str, Goods] = {}
    unclear = 0
    for line, line_said, split in rows:
        if not gone:
            continue
        sent = packed.get(line["key"], {"qty": 0})["qty"] if gone == "store" else line["qty"]
        if split is None and sent is not None and len(line_said) == 1:
            split = {next(iter(line_said)): sent}
        unclear += sent is None
        figures[line["key"]] = goods_of(sent or 0, _units(recorded, line["key"]), _units(sales, line["key"]), split or {})

    # What only the register tells of coming back is kept as one entry, so that its time is known.
    told = next((r for r in returns if r["how"] == "register"), None)
    again = [{"key": key, "qty": g.again} for key, g in figures.items() if g.again > 0]
    if not again:
        told = None
    elif not told or told["items"] != again:
        # `seen`: Stockroom knew these goods as out, so they came back since. Otherwise they had gone and come back before it heard of them.
        told = {"id": told["id"] if told else ObjectId(), "how": "register", "items": again, "at": at, "seen": told["seen"] if told else _gone_by(before) != ""}
    returns = [*recorded, *([told] if told else [])]

    lines, out, back = [], {}, {}
    for line, _, split in rows:
        key, product, g = line["key"], products.get(line["key"]), figures.get(line["key"])
        took = put = 0.0
        if product and g:
            counted = _was_counted(dispatch, parsed["date"], product)
            took = g.sent if counted else 0
            put = round_qty(sum(i["qty"] for r in returns for i in r["items"] if i["key"] == key and (counted or (r["seen"] and r["at"]["at"] >= product["firstReceivedAt"]))))
            for account, units in ((out, took), (back, put)):
                if units:
                    account[(key, product["key"])] = units
        lines.append(
            {
                **line,
                "productKey": product["key"] if product else None,
                "stock": _effect(line, product, gone, dispatch, key in packed, g, took),
                "split": split,
                "sent": g.sent if g else 0,
                "back": g.back if g else 0,
                "sold": g.sold if g else 0,
                "out": g.out if g else 0,
                "took": took,
                "put": put,
            }
        )

    trial = None
    if said & {"trial", "rts", "bill"} and not of:
        total = add_up(list(figures.values()))
        since = indian_day(dispatch["at"]["at"]) if gone == "store" else parsed["date"]
        trial = {"state": state_of(gone != "", total, unclear), **total, "since": since, "unclear": unclear}
    fields = {**header, "lines": lines, "kinds": kinds, "kind": kind, "ask": ask, "trial": trial, "returns": returns, "returnOf": of}
    return {"fields": fields, "dispatch": dispatch, "out": out, "back": back}


def _effect(line: dict, product: dict | None, gone: str, dispatch: dict | None, is_packed: bool, g: Goods | None, took: float) -> str:
    """What became of a line's goods, for the screens to say."""
    if (dispatch or {}).get("because") == "document":
        return "return-of"
    if not product:
        return "not-received"
    if (dispatch or {}).get("because") == "stay":
        return "stays"
    if not gone:
        return "unclear" if line["qty"] is None else "awaiting-dispatch"
    if gone == "store" and not is_packed:
        return "not-packed"
    if gone == "register" and line["qty"] is None and not g.sent:
        return "unclear"
    if not took:
        return "before-stock"
    return "on-trial" if g.out > 0 else "sold" if g.sold > 0 else "came-back" if g.back > 0 else "out"


def _n(value: float) -> str:
    return f"{value:,.3f}".rstrip("0").rstrip(".")


def changes_since_dispatch(c: dict) -> list[str]:
    """Where the register now differs from what was packed and sent, in words. Stock follows what was packed."""
    if _gone_by(c) != "store":
        return []
    packed = _packed(c)
    out = []
    for l in c["lines"]:
        if l.get("dropped"):
            continue
        item = packed.pop(l["key"], None)
        sent = item["qty"] if item else 0
        if l["qty"] is None:
            out.append(f"{l['model']}: the register's quantity isn't clear any more. {_n(sent)} went out.")
        elif abs(l["qty"] - sent) > SLACK:
            out.append(f"{l['model']}: the register now says {_n(l['qty'])}, but {_n(sent)} went out.")
    out += [f"{p.get('model') or key}: {_n(p['qty'])} went out, but it isn't on the register's challan any more." for key, p in packed.items()]
    return out


def against_the_register(c: dict) -> list[str]:
    """Where what people recorded here and the register's remark can't both be right. What was recorded here counts."""
    trial = c.get("trial") or {}
    if trial.get("state") not in ("sold", "returned"):
        return []
    said = {kind for l in c["lines"] for kind in (l.get("split") or {})}
    if "rts" in said and trial["sold"] > 0 and "bill" not in said:
        numbers = ", ".join(dict.fromkeys(s["number"] for s in c.get("sales", []) if s.get("number")))
        return [f"The register says these goods came back, but {_n(trial['sold'])} were sold here{f' on bill {numbers}' if numbers else ''}. If they did come back, the owner can undo the bill first."]
    if "bill" in said and trial["state"] == "returned":
        return ["The register says this is billed, but everything on it was returned here."]
    return []


def is_held(c: dict) -> bool:
    """Nothing is done with its goods until a person says what the challan is."""
    return c.get("kind") == ""


def _identity_of(c: dict) -> str:
    return f"{number_key(c['number'])}|{c['date']}"


HEADER = ("number", "date", "company", "status", "statusKind", "salesPerson")


def _header_of(c: dict) -> dict:
    return {k: c[k] for k in HEADER}


def _settle(db, session, team_id: ObjectId, id: ObjectId, wanted: dict[tuple[str, str], float], at: dict, party: str, day: str, event: ObjectId, kinds: tuple[str, str, str], coming_back: bool = False) -> bool:
    """
    Moves stock by the difference between what a challan should have done and what the ledger says it
    did: once for goods leaving, once for goods coming back. `kinds` names a first move, a further one
    and one that takes units back off.
    """
    sign = 1 if coming_back else -1
    account = {"$in": list(BACK_AGAIN)} if coming_back else {"$nin": list(BACK_AGAIN)}
    done: dict[tuple[str, str], float] = {}
    for g in db.stock_moves.aggregate(
        [{"$match": {"teamId": team_id, "source.challanId": id, "kind": account}}, {"$group": {"_id": {"line": "$source.lineKey", "product": "$productKey"}, "qty": {"$sum": "$qty"}}}],
        session=session,
    ):
        done[(g["_id"]["line"], g["_id"]["product"])] = sign * g["qty"]
    moved = False
    for pair in dict.fromkeys([*done, *wanted]):
        line_key, product_key = pair
        before = done.get(pair, 0)
        delta = round_qty(wanted.get(pair, 0) - before)
        if abs(delta) <= SLACK:
            continue
        moved = True
        qty = sign * delta
        db.stock_moves.insert_one(
            {
                "_id": ObjectId(),
                "teamId": team_id,
                "productKey": product_key,
                "locationId": None,
                "qty": qty,
                "kind": kinds[2] if delta < 0 else kinds[1] if before > SLACK else kinds[0],
                "sourceKey": f"challan:{id}:{line_key}:{product_key}:{event}{':back' if coming_back else ''}",
                "source": {"challanId": id, "lineKey": line_key},
                "party": party,
                "at": at,
                "day": day,
            },
            session=session,
        )
        db.products.update_one({"teamId": team_id, "key": product_key}, {"$inc": {"onHand": qty}}, session=session)
        db.stock.update_one(
            {"teamId": team_id, "productKey": product_key, "locationId": None},
            {"$inc": {"onHand": qty}, "$setOnInsert": {"_id": ObjectId(), "firstReceivedAt": at["at"]}},
            upsert=True,
            session=session,
        )
    return moved


def _product_lookup(db, session, team_id: ObjectId, keys: list[str]) -> dict[str, dict]:
    return _products_by_key(list(db.products.find({"teamId": team_id, "codes": {"$in": keys}}, {"key": 1, "codes": 1, "firstReceivedAt": 1}, session=session)))


def apply_challan(db, session, actor: Actor, at: dict, parsed: dict, import_id: ObjectId, from_upload: bool = True, kind: str | None = None, others: Others | None = None) -> str:
    """
    Saves one challan and brings stock in line with it. Runs inside a transaction. Returns added,
    changed or unchanged. A dispatch, a return or a bill passes from_upload=False, so the challan
    still shows its last upload, and may name the kind of stock move (an undone dispatch).
    """
    team_id = actor.team_id
    others = others or Others(db, team_id)
    identity = _identity_of(parsed)
    existing = db.challans.find_one({"teamId": team_id, "identity": identity}, session=session)
    id = existing["_id"] if existing else ObjectId()
    products = _product_lookup(db, session, team_id, [l["key"] for l in parsed["lines"]] + (list(_packed(existing)) if existing else []))
    new = _work_out(parsed, existing, products, at, others)
    fields, dispatch = new["fields"], new["dispatch"]

    first = "sent_out" if fields["kind"] in ("bill", "other", "") else "trial_out"
    leaving = (kind or first, kind or "sent_out_changed", kind or "sent_out_changed")
    moved = _settle(db, session, team_id, id, new["out"], at, parsed["company"], parsed["date"], import_id, leaving)
    moved |= _settle(db, session, team_id, id, new["back"], at, parsed["company"], indian_day(at["at"]), import_id, ("trial_back", "trial_back", "trial_back_undone"), coming_back=True)

    same = existing and not moved and existing.get("dispatch") == dispatch and all(k in existing and existing[k] == v for k, v in fields.items())
    if not same:
        update: dict = {"$set": {**fields, **({"dispatch": dispatch} if dispatch else {})}}
        if from_upload:
            update["$set"] |= {"importId": import_id, "updated": at}
            update["$setOnInsert"] = {"_id": id, "teamId": team_id, "identity": identity, "created": at}
        if existing and existing.get("dispatch") and not dispatch:
            update["$unset"] = {"dispatch": ""}
        db.challans.update_one({"teamId": team_id, "identity": identity}, update, upsert=from_upload, session=session)

    was_of = (existing or {}).get("returnOf")
    if was_of and was_of != fields["returnOf"]:
        note_return(db, session, actor, at, was_of, id, parsed["number"], None, others)
    if fields["returnOf"]:
        items = [{"key": l["key"], "qty": l["qty"]} for l in fields["lines"] if l["qty"]]
        note_return(db, session, actor, at, fields["returnOf"], id, parsed["number"], items, others)
    return "unchanged" if same else "changed" if existing else "added"


def note_return(db, session, actor: Actor, at: dict, trial_id: ObjectId, document_id: ObjectId, number: str, items: list[dict] | None, others: Others) -> None:
    """
    A challan that is the return of another challan's goods: writes the return on that one, or takes
    it off again (items=None). Never more than is out, so a return typed too high adds nothing to stock.
    """
    c = db.challans.find_one({"_id": trial_id, "teamId": actor.team_id}, session=session)
    if not c:
        return
    old = next((r for r in c.get("returns", []) if r.get("from") == document_id), None)
    rest = [r for r in c.get("returns", []) if r is not old]
    room = {l["key"]: round_qty((l["out"] if _gone_by(c) else l["qty"] or 0) + _units([old] if old else [], l["key"])) for l in c["lines"] if "out" in l}
    fitting = [{"key": i["key"], "qty": min(i["qty"], room.get(i["key"], 0))} for i in items or []]
    fitting = [i for i in fitting if i["qty"] > 0]
    for i in items or []:
        over = round_qty(i["qty"] - _units([{"items": fitting}], i["key"]))
        if over > 0:
            model = next((l["model"] for l in c["lines"] if l["key"] == i["key"]), i["key"])
            others.notes.append(f"Challan {number} returns {_n(i['qty'])} of {model}, which is {_n(over)} more than was out on challan {c['number']}. The extra isn't counted.")
    if (old["items"] if old else []) == fitting:
        return
    if fitting:
        entry = {"id": document_id, "how": "challan", "from": document_id, "number": number, "items": fitting, "at": at, "seen": old["seen"] if old else _gone_by(c) != ""}
        rest.append(entry)
    db.challans.update_one({"_id": trial_id}, {"$set": {"returns": rest}}, session=session)
    apply_challan(db, session, actor, at, parsed_of(c), ObjectId(), from_upload=False, others=others)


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
        if c.get("sales"):
            raise conflict("A bill was closed against this challan. Undo that first, then remove it.")
        if _gone_by(c) == "store":
            raise conflict("This challan's goods were packed and sent. Undo the dispatch first, then remove it.")
        document = next((r for r in c.get("returns", []) if r["how"] == "challan"), None)
        if document:
            raise conflict(f"Challan {document['number']} records the return of these goods. Remove that one first.")
        for coming_back in (False, True):
            _settle(db, session, actor.team_id, id, {}, at, c["company"], c["date"], ObjectId(), ("challan_removed",) * 3, coming_back)
        # Its number stays in the history of the products it moved.
        db.stock_moves.update_many({"teamId": actor.team_id, "source.challanId": id}, {"$set": {"source.number": c["number"]}}, session=session)
        db.dispatches.delete_one({"teamId": actor.team_id, "challanId": id}, session=session)
        if c.get("returnOf"):
            note_return(db, session, actor, at, c["returnOf"], id, c["number"], None, Others(db, actor.team_id))

    db.transaction(work)


def remember_what_was_packed(db) -> int:
    """
    Once, for challans dispatched before the packed quantities were kept on them: copies them over
    from the packing, and works their lines out again by today's rules.
    """
    fixed = 0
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


def is_return(db, c: dict) -> bool:
    """Whether a saved challan reads as a return."""
    return _reads_as_return(parsed_of(c), Others(db, c["teamId"]))


def _reads_as_return(parsed: dict, others: Others) -> bool:
    return any("rts" in (said.kind, said.hint) for said in (read_remark(r, q, parsed["company"], others.knows) for r, q in remarks_of(parsed).items()))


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
    existing = {c["identity"]: c for c in db.challans.find({"teamId": team_id, "identity": {"$in": [_identity_of(c) for c in parsed["challans"]]}})}
    known = _products_by_key(list(db.products.find({"teamId": team_id}, {"key": 1, "codes": 1, "firstReceivedAt": 1})))
    others = Others(db, team_id, frozenset(number_key(c["number"]) for c in parsed["challans"]))
    counts = {"added": 0, "changed": 0, "unchanged": 0}
    sorted_as = {"trial": 0, "rts": 0, "bill": 0, "other": 0, "mixed": 0, "ask": 0}
    plain: list[UpdateOne] = []
    new = [c for c in parsed["challans"] if _identity_of(c) not in existing]

    def save(challan: dict) -> None:
        before = existing.get(_identity_of(challan))
        result = _work_out(challan, before, known, at, others)
        fields, dispatch = result["fields"], result["dispatch"]
        sorted_as["ask" if fields["ask"] else fields["kind"]] += 1
        if before and before.get("dispatch") == dispatch and all(k in before and before[k] == v for k, v in fields.items()):
            counts["unchanged"] += 1
        elif before or result["out"] or result["back"] or fields["returnOf"]:
            counts[db.transaction(lambda session: apply_challan(db, session, actor, at, challan, import_id, others=others))] += 1
        else:
            whole = {**fields, **({"dispatch": dispatch} if dispatch else {}), "importId": import_id, "updated": at}
            first = {"_id": ObjectId(), "teamId": team_id, "identity": _identity_of(challan), "created": at}
            plain.append(UpdateOne({"teamId": team_id, "identity": first["identity"]}, {"$setOnInsert": {**whole, **first}}, upsert=True))
            counts["added"] += 1

    # Returns come last: which trial they close depends on what the rest of the sheet says is still out.
    returns = [not _known(existing.get(_identity_of(c))) and _reads_as_return(c, others) for c in parsed["challans"]]
    for last in (False, True):
        for challan, waits in zip(parsed["challans"], returns):
            if waits == last:
                save(challan)
        if plain:
            db.challans.bulk_write(plain, ordered=False)
            plain.clear()
    parsed["problems"] += _left_behind(db, team_id, new, parsed["challans"]) + list(dict.fromkeys(others.notes))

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
    to_choose = db.challans.count_documents({"teamId": team_id, "ask": True})
    return {"challans": len(parsed["challans"]), **counts, "sorted": sorted_as, "toChoose": to_choose, "problems": parsed["problems"]}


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


def units_of(lines: list[dict]) -> float:
    return round_qty(sum(l["qty"] for l in lines if l["qty"] is not None))


def dispatch_state(c: dict) -> str:
    """
    waiting, packing or dispatched. "register": its goods left without being packed here. "none":
    there is nothing to pack, or nobody has said yet what the challan is.
    """
    d = c.get("dispatch")
    if not d:
        return "none" if is_held(c) else "waiting"
    if d.get("by") == "register":
        return "register" if _gone_by(c) else "none"
    if d.get("status") == "confirmed":
        return "dispatched"
    return "none" if is_held(c) else "packing"


NO_GOODS = {"state": "", "sent": 0, "back": 0, "sold": 0, "out": 0, "toBill": 0, "since": "", "unclear": 0}

# What a row of the challan list needs: it opens often, so the rest stays in the database.
LISTED = dict.fromkeys(
    ("number", "date", "company", "status", "statusKind", "salesPerson", "kind", "ask", "trial", "dispatch", "returnOf", "lines.key", "lines.model", "lines.qty", "lines.stock", "lines.dropped"), 1
)


def list_challans(db, actor: Actor) -> dict:
    newest = [("date", -1), ("_id", -1)]
    challans = list(db.challans.find({"teamId": actor.team_id}, LISTED).sort(newest).limit(SHOWN))
    if len(challans) == SHOWN:
        # However old they are, challans still to be packed or told apart are always listed.
        shown = {c["_id"] for c in challans}
        waiting = db.challans.find({"teamId": actor.team_id, "$or": [{"dispatch": {"$exists": False}}, {"dispatch.status": "packing"}, {"ask": True}]}, LISTED).sort(newest).limit(SHOWN)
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
                "kind": c.get("kind", ""),
                "ask": c.get("ask", False),
                "salesPerson": c["salesPerson"],
                "lines": sum(1 for l in c["lines"] if not l.get("dropped")),
                "units": units_of(c["lines"]),
                "trial": c.get("trial") or NO_GOODS,
                "unclear": sum(1 for l in c["lines"] if l["qty"] is None and not l.get("dropped")),
                "models": " ".join(l["model"] for l in c["lines"]),
                "dispatch": dispatch_state(c),
                "changed": bool(changes_since_dispatch(c)),
            }
            for c in challans
        ],
        "toChoose": db.challans.count_documents({"teamId": actor.team_id, "ask": True}),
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
    linked = [i for i in [c.get("returnOf"), *(k.get("of") for k in c.get("kinds", []))] if i]
    numbers = {x["_id"]: x["number"] for x in db.challans.find({"teamId": actor.team_id, "_id": {"$in": linked}}, {"number": 1})} if linked else {}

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
            "remarks": [{"remark": s["remark"], "qty": s["qty"]} for s in l.get("said") or []],
            "dropped": l.get("dropped", False),
            "productKey": l.get("productKey"),
            "stock": l["stock"],
            **{k: l.get(k, 0) for k in ("sent", "back", "sold", "out", "took", "put")},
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
        "kind": c.get("kind", ""),
        "ask": c.get("ask", False),
        "kinds": [
            {"remark": k["remark"], "kind": k["kind"] or "", "how": k["how"], "goods": k.get("goods") or "", "note": k.get("note", ""), "by": stamp_view(k["by"]) if k.get("by") else None}
            for k in c.get("kinds", [])
        ],
        "salesPerson": c["salesPerson"],
        "updated": stamp_view(c["updated"]),
        "dispatch": dispatch_state(c),
        "trial": c.get("trial") or NO_GOODS,
        "returnOf": {"id": str(c["returnOf"]), "number": numbers[c["returnOf"]]} if c.get("returnOf") in numbers else None,
        "changes": changes_since_dispatch(c),
        "notes": against_the_register(c),
        "history": _history(c),
        "lines": [line_view(l) for l in c["lines"]],
    }


def _history(c: dict) -> list[dict]:
    """What happened to the challan's goods, the latest first."""
    model = {l["key"]: l["model"] for l in c["lines"]}

    def items(entry: dict) -> list[dict]:
        return [{"model": model.get(i["key"], i["key"]), "qty": i["qty"]} for i in entry["items"]]

    def event(what: str, at: dict, entry: dict | None = None, **more) -> dict:
        e = entry or {}
        return {
            "what": what, "at": stamp_view(at), "id": str(e["id"]) if e.get("id") else "", "items": items(e) if "items" in e else [], "note": e.get("note", ""),
            "number": e.get("number", ""), "link": "", "undone": stamp_view(e["undone"]) if e.get("undone") else None, **more,
        }

    out = [event("added", c.get("created") or c["updated"])]
    for k in c.get("choices", []):
        out.append(event("chosen", k["by"], {"note": k.get("note", "")}, number=k["kind"]))
    d = c.get("dispatch") or {}
    if d.get("status") == "confirmed":
        out.append(event("dispatched", d["at"], {"items": d.get("packed", [])}))
    elif d.get("marked"):
        out.append(event("marked", d["at"]))
    elif d.get("because") == "remark":
        out.append(event("left", d["at"]))
    for r in [*c.get("returns", []), *(u for u in c.get("undone", []) if u["entry"] == "return")]:
        out.append(event({"person": "returned", "register": "returned-register", "challan": "returned-challan"}[r["how"]], r["at"], r, link=str(r["from"]) if r.get("from") else ""))
    for s in [*c.get("sales", []), *(u for u in c.get("undone", []) if u["entry"] == "sale")]:
        out.append(event("sold", s["at"], s, link=str(s["billId"]) if s.get("billId") else ""))
    # What was noted last comes first, also among things that happened in the same moment.
    return sorted(reversed(out), key=lambda e: e["at"]["at"], reverse=True)
