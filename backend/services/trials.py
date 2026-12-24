"""
Goods out with customers on trial: who has what, what came back, and what was sold. Also the
challans whose remark isn't plain, which wait here for a person to say what they are.

A return can be told in three ways, and each unit still counts once (rules/trial.py): a person
writes it down here, the register marks the challan RTS, or another challan is the return.
"""

from datetime import date

from bson import ObjectId
from bson.regex import Regex

from ..core import Actor, AppError, conflict, indian_day, invalid, not_found, now, stamp
from ..rules.js import re
from ..rules.quantity import round_qty
from ..rules.reconcile import loose_code
from ..rules.remark import fold_remark, read_remark
from ..rules.trial import OPEN
from .challans import ON_ITS_WORD, Others, apply_challan, dispatch_state, parsed_of, remarks_of, to_bill, units_of

SLACK = 1e-6
SHOWN = 200


def find_challan(db, session, actor: Actor, id: ObjectId) -> dict:
    c = db.challans.find_one({"_id": id, "teamId": actor.team_id}, session=session)
    if not c:
        raise not_found("This challan isn't in Stockroom.")
    return c


def _n(value: float) -> str:
    return f"{value:,.3f}".rstrip("0").rstrip(".")


# -------------------------------------------------- challans nobody can tell apart


def waiting(db, actor: Actor) -> dict:
    """What waits for somebody, for the number in the menu: challans to sort, and billed trials without their bill."""
    count = lambda query: db.challans.count_documents({"teamId": actor.team_id, **query})
    return {"sort": count({"ask": True}), "bills": count({"trial.state": "bill"})}


def to_choose(db, actor: Actor) -> dict:
    """The challans waiting for a person to say what they are, those with the same remark together."""
    waiting = list(db.challans.find({"teamId": actor.team_id, "ask": True}).sort([("date", 1), ("_id", 1)]).limit(1000))
    others = Others(db, actor.team_id)
    groups: dict[tuple, dict] = {}
    for c in waiting:
        parsed = parsed_of(c)
        under = remarks_of(parsed)
        for k in c.get("kinds", []):
            if k["kind"] is not None or k["how"] == "same":
                continue
            said = read_remark(k["remark"], under.get(k["remark"]), c["company"], others.knows)
            keys = [l["key"] for l in c["lines"]]
            row = {
                "id": str(c["_id"]),
                "number": c["number"],
                "date": c["date"],
                "company": c["company"],
                "products": [l["model"] for l in parsed["lines"]][:20],
                "units": units_of(parsed["lines"]),
            }
            if said.kind == "rts":
                # Plainly a return, but of which goods: its own, or another challan's still out with this customer?
                matches = others.by_number(said.ref) if said.ref else others.out_with(c["company"], keys, c["_id"])
                found = list(db.challans.find({"_id": {"$in": [m["_id"] for m in matches if m["_id"] != c["_id"]]}}, {"number": 1, "date": 1, "company": 1, "lines": 1}).limit(20))
                row["matches"] = [
                    {"id": str(m["_id"]), "number": m["number"], "date": m["date"], "company": m["company"], "goods": [f"{_n(l.get('out', 0))} × {l['model']}" for l in m["lines"] if l["key"] in keys and l.get("out", 0) > 0]}
                    for m in found
                ]
                groups[("which", c["_id"], k["remark"])] = {"remark": k["remark"], "hint": "rts", "goods": "", "why": "These goods may be another challan's, still out on trial.", "note": "", "which": True, "challans": [row]}
                continue
            before = _chosen_before(db, actor, k["remark"])
            group = groups.setdefault(
                ("remark", k["remark"], said.why),
                {
                    "remark": k["remark"],
                    "hint": before["kind"] if before else said.hint or "",
                    "goods": (before.get("goods") or "") if before else "left" if said.hint == "other" and "used" in said.why else "",
                    "why": said.why,
                    "note": before.get("note", "") if before else "",
                    "which": False,
                    "challans": [],
                },
            )
            group["challans"].append({**row, "matches": []})
    return {"groups": list(groups.values()), "challans": len(waiting)}


def _chosen_before(db, actor: Actor, remark: str) -> dict | None:
    """What a person last chose for the very same remark, to offer it first."""
    if not remark:
        return None
    c = db.challans.find_one({"teamId": actor.team_id, "choices.remark": remark}, {"choices": 1}, sort=[("_id", -1)])
    return next((k for k in reversed(c["choices"]) if k["remark"] == remark), None) if c else None


def choose(db, actor: Actor, challan_ids: list[ObjectId], remark: str, kind: str, goods: str | None, note: str, of: ObjectId | None) -> int:
    """
    A person says what these challans are, for this remark on them. It is kept with the challan,
    and holds for as long as the register says the same. Changing what is already settled moves
    stock both ways, so that is for the owner.
    """
    folded = fold_remark(remark)
    if kind == "other":
        if goods not in ("pack", "left", "stay"):
            raise invalid("Say what happens to the goods: packed here, already gone, or not leaving.")
        if not note and not folded:
            raise invalid("Write what this challan is.")
    if of and (kind != "rts" or len(challan_ids) != 1):
        raise invalid("Only a return can be linked to another challan.")
    at = stamp(actor)
    others = Others(db, actor.team_id)
    for id in dict.fromkeys(challan_ids):

        def work(session, id=id) -> None:
            c = find_challan(db, session, actor, id)
            entry = next((k for k in c.get("kinds", []) if k["remark"] == folded), None)
            if not entry:
                raise conflict(f"The remark on challan {c['number']} has changed. Reload the page to see what it says now.")
            if entry["kind"] is not None and actor.role != "owner":
                raise AppError("FORBIDDEN", f"Challan {c['number']} is already sorted. Only the team owner can change that.")
            if c.get("sales") and kind in ("rts", "other"):
                raise conflict(f"Challan {c['number']} has a bill against it. Undo that first.")
            if kind == "other" and any(r["how"] != "register" for r in c.get("returns", [])):
                raise conflict(f"Goods came back on challan {c['number']}. Undo that return first.")
            if of:
                trial = find_challan(db, session, actor, of)
                if trial["_id"] == c["_id"] or not trial.get("trial"):
                    raise invalid("That challan isn't a trial.")
            choice = {"remark": folded, "kind": kind, "how": "chosen", "by": at, "note": note, **({"goods": goods} if kind == "other" else {}), **({"of": of} if of else {})}
            change: dict = {"$push": {"choices": choice}}
            d = c.get("dispatch") or {}
            if kind == "other" and goods != "left" and d.get("by") == "register" and d.get("because") not in ON_ITS_WORD:
                change["$unset"] = {"dispatch": ""}  # it was marked as gone, and hasn't left after all
            db.challans.update_one({"_id": id}, change, session=session)
            apply_challan(db, session, actor, at, parsed_of(c), ObjectId(), from_upload=False, others=others)

        db.transaction(work)
    return len(dict.fromkeys(challan_ids))


# ---------------------------------------------------------------- returns


def record_return(db, actor: Actor, challan_id: ObjectId, items: list[dict], note: str) -> None:
    """Goods of a trial came back to the store: they go back into stock, and the trial stays open for the rest."""
    wanted: dict[str, float] = {}
    for i in items:
        if i["qty"] > 0:
            wanted[i["key"]] = round_qty(wanted.get(i["key"], 0) + i["qty"])
    if not wanted:
        raise invalid("Enter how many came back.")
    at = stamp(actor)

    def work(session) -> None:
        c = find_challan(db, session, actor, challan_id)
        if not c.get("trial"):
            raise conflict("This challan isn't a trial, so nothing on it can come back.")
        if c["trial"]["state"] == "to-pack":
            raise conflict("These goods haven't left the store yet: the dispatch isn't confirmed.")
        lines = {l["key"]: l for l in c["lines"]}
        for key, qty in wanted.items():
            line = lines.get(key)
            if not line:
                raise invalid("That product isn't on this challan.")
            if qty > line["out"] + SLACK:
                raise conflict(f"Only {_n(line['out'])} of {line['model']} {'is' if line['out'] == 1 else 'are'} still out." if line["out"] > 0 else f"None of {line['model']} is out any more.")
        entry = {"id": ObjectId(), "how": "person", "items": [{"key": k, "qty": q} for k, q in wanted.items()], "at": at, "seen": True, "note": note}
        db.challans.update_one({"_id": challan_id}, {"$push": {"returns": entry}}, session=session)
        apply_challan(db, session, actor, at, parsed_of(c), ObjectId(), from_upload=False)

    db.transaction(work)


def undo_return(db, actor: Actor, challan_id: ObjectId, return_id: ObjectId) -> None:
    """For the owner: a return written down by mistake. Its units leave stock again and are out on trial."""
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can undo a return.")
    at = stamp(actor)

    def work(session) -> None:
        c = find_challan(db, session, actor, challan_id)
        entry = next((r for r in c.get("returns", []) if r["id"] == return_id), None)
        if not entry:
            raise conflict("That return was already undone.")
        if entry["how"] == "challan":
            raise conflict(f"Challan {entry['number']} records this return. Open that one to change it.")
        if entry["how"] == "register":
            raise conflict("The register says these goods came back. Correct its remark and upload it again.")
        db.challans.update_one({"_id": challan_id}, {"$pull": {"returns": {"id": return_id}}, "$push": {"undone": {**entry, "entry": "return", "undone": at}}}, session=session)
        apply_challan(db, session, actor, at, parsed_of(c), ObjectId(), from_upload=False)

    db.transaction(work)


def close_without_bill(db, actor: Actor, challan_ids: list[ObjectId]) -> int:
    """
    For the owner: billed long ago, and nobody will upload the bill. Closes the trial as sold, for
    what the register says is billed. No stock moves: the goods had left already.
    """
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can close a trial without its bill.")
    at = stamp(actor)
    closed = 0
    for id in dict.fromkeys(challan_ids):

        def work(session, id=id) -> bool:
            c = db.challans.find_one({"_id": id, "teamId": actor.team_id}, session=session)
            items = [{"key": l["key"], "qty": to_bill(l)} for l in (c or {}).get("lines", []) if to_bill(l) > 0]
            if not items or not c.get("trial"):
                return False
            entry = {"id": ObjectId(), "billId": None, "number": "", "items": items, "at": at, "note": "Closed without uploading the bill"}
            db.challans.update_one({"_id": id}, {"$push": {"sales": entry}}, session=session)
            apply_challan(db, session, actor, at, parsed_of(c), ObjectId(), from_upload=False)
            return True

        closed += db.transaction(work)
    if not closed:
        raise conflict("These trials are already closed.")
    return closed


# ------------------------------------------------------------------- views

SHOW = {"open": list(OPEN), "to-pack": ["to-pack"], "bill": ["bill"], "returned": ["returned"], "sold": ["sold"], "all": None}


def trial_list(db, actor: Actor, show: str, search: str) -> dict:
    """The trials of one kind, with the totals of all of them. Those still out come longest out first."""
    today = date.fromisoformat(indian_day(now()))
    mine = {"teamId": actor.team_id}
    totals = {
        g["_id"]: g
        for g in db.challans.aggregate([{"$match": {**mine, "trial.state": {"$exists": True}}}, {"$group": {"_id": "$trial.state", "n": {"$sum": 1}, "out": {"$sum": "$trial.out"}, "toBill": {"$sum": "$trial.toBill"}}}])
    }
    customers = next(iter(db.challans.aggregate([{"$match": {**mine, "trial.state": {"$in": list(OPEN)}}}, {"$group": {"_id": {"$toUpper": "$company"}}}, {"$count": "n"}])), {"n": 0})["n"]

    states = SHOW[show]
    query: dict = {**mine, "trial.state": {"$in": states} if states else {"$exists": True}}
    term = search.strip()
    if term:
        words = Regex(re.escape(term), "i")
        folded = loose_code(term)
        query["$or"] = [{"number": words}, {"company": words}, {"lines.model": words}, {"sales.number": words}, *([{"lines.key": Regex(re.escape(folded))}] if len(folded) >= 3 else [])]
    order = [("trial.since", 1), ("_id", 1)] if show in ("open", "bill", "to-pack") else [("date", -1), ("_id", -1)]
    found = list(db.challans.find(query).sort(order).limit(SHOWN + 1))
    rows = found[:SHOWN]
    keys = {l["productKey"] for c in rows for l in c["lines"] if l.get("productKey")}
    names = {p["key"]: p["name"] for p in db.products.find({**mine, "key": {"$in": list(keys)}}, {"key": 1, "name": 1})}

    def count(*of: str) -> int:
        return sum(totals[s]["n"] for s in of if s in totals)

    to_bill_units = round_qty(sum(t["toBill"] for t in totals.values()))
    return {
        "trials": [_trial_view(c, names, today) for c in rows],
        "more": len(found) > SHOWN,
        "counts": {"open": count(*OPEN), "toPack": count("to-pack"), "bill": count("bill"), "returned": count("returned"), "sold": count("sold"), "all": sum(t["n"] for t in totals.values())},
        "out": round_qty(sum(t["out"] for t in totals.values()) - to_bill_units),
        "toBill": to_bill_units,
        "customers": customers,
        "toChoose": db.challans.count_documents({**mine, "ask": True}),
    }


def _trial_view(c: dict, names: dict[str, str], today: date) -> dict:
    t = c["trial"]
    bills = {str(s["billId"]): s["number"] for s in c.get("sales", []) if s.get("billId")}
    return {
        "id": str(c["_id"]),
        "number": c["number"],
        "date": c["date"],
        "company": c["company"],
        "status": c["status"],
        "salesPerson": c["salesPerson"],
        "ask": c.get("ask", False),
        "dispatch": dispatch_state(c),
        "daysOut": max(0, (today - date.fromisoformat(t["since"])).days),
        "trial": t,
        "units": units_of(c["lines"]),
        "bills": [{"id": id, "number": number} for id, number in bills.items()],
        "closedWithout": any(not s.get("billId") for s in c.get("sales", [])),
        "lines": [
            {"model": l["model"], "name": names.get(l.get("productKey") or "", ""), "productKey": l.get("productKey"), "qty": l["qty"], **{k: l.get(k, 0) for k in ("sent", "back", "sold", "out")}}
            for l in c["lines"]
        ],
    }
