"""
The team owner's view of who did what: an activity log of every change made in Stockroom, and a
sign-in log. Entries are written after a change succeeds and are never edited. A failure to write
one never stops the change itself.

activity: {teamId, at, userId, name, action, text, link}   kept 400 days
signins:  {teamId, userId, name, email, at, event, ip, device}   kept 180 days
"""

import logging
import re
from datetime import datetime

from bson import ObjectId

from ..core import Actor, AppError, iso, now

log = logging.getLogger("stockroom")

KEEP_ACTIVITY_DAYS = 400
KEEP_SIGNINS_DAYS = 180
PAGE = 100


def _n(value) -> str:
    return f"{float(value):,.3f}".rstrip("0").rstrip(".") if value is not None else "?"


def _invoice(db, actor: Actor, id) -> tuple[str, str]:
    i = db.invoices.find_one({"_id": id, "teamId": actor.team_id}, {"invoiceNumber": 1, "supplier": 1}) if id else None
    if not i:
        return "an invoice", ""
    who = f" from {i['supplier']}" if i.get("supplier") else ""
    return (f"invoice {i['invoiceNumber']}{who}" if i.get("invoiceNumber") else f"an invoice{who}"), f"/invoices/{id}"


def _challan(db, actor: Actor, id, page: str = "/dispatch") -> tuple[str, str]:
    c = db.challans.find_one({"_id": id, "teamId": actor.team_id}, {"number": 1, "company": 1})
    if not c:
        return "a challan", ""
    return f"challan {c['number']}" + (f" ({c['company']})" if c.get("company") else ""), f"{page}/{id}"


def _bill(db, actor: Actor, id) -> tuple[str, str]:
    b = db.bills.find_one({"_id": id, "teamId": actor.team_id}, {"number": 1, "customer": 1})
    if not b:
        return "a bill", ""
    return (f"bill {b['number']}" if b["number"] else "a bill") + (f" ({b['customer']})" if b["customer"] else ""), f"/dispatch/bills/{id}"


def _units(items: list[dict]) -> str:
    n = sum(i["qty"] for i in items)
    return f"{_n(n)} {'unit' if n == 1 else 'units'}"


def _batch(db, actor: Actor, id) -> tuple[str, str]:
    b = db.batches.find_one({"_id": id, "teamId": actor.team_id}, {"name": 1})
    return (f"batch “{b['name']}”" if b else "a batch"), (f"/receiving/{id}" if b else "")


def _photo_batch(db, actor: Actor, photo_id) -> tuple[str, str]:
    p = db.photos.find_one({"_id": photo_id, "teamId": actor.team_id}, {"batchId": 1})
    return _batch(db, actor, p["batchId"]) if p else ("a batch", "")


def _product(db, actor: Actor, challan_id, key: str) -> str:
    c = db.challans.find_one({"_id": challan_id, "teamId": actor.team_id, "lines.key": key}, {"lines.$": 1})
    return c["lines"][0]["model"] if c else key


def _receipt(db, actor: Actor, photo_id) -> str:
    r = db.receipts.find_one({"teamId": actor.team_id, "photoId": photo_id}, {"productCode": 1, "total": 1}, sort=[("_id", -1)])
    return f"{_n(r['total'])} × {r['productCode']}" if r else "a box"


# Changes that aren't worth a line: readings and drafts saved by the screens as the receiver types.
SKIP = {"invoices.tryReading", "invoices.applyReading", "receiving.applyReading", "receiving.saveItem", "bills.applyReading", "bills.readPhoto", "auth.login", "auth.register", "auth.logout", "auth.resetPassword", "auth.changePassword"}


def before(ctx, name: str, data) -> dict:
    """What a change will remove, read before it runs, so the log can still name it."""
    db, actor = ctx.db, ctx.actor
    if not actor or name in SKIP:
        return {}
    try:
        if name == "invoices.discard":
            return {"label": _invoice(db, actor, data["id"])}
        if name == "challans.remove":
            return {"label": _challan(db, actor, data["id"])[0]}
        if name == "bills.discard":
            return {"label": _bill(db, actor, data["id"])[0]}
        if name == "receiving.void":
            return {"what": _receipt(db, actor, data["photoId"])}
        if name == "team.remove":
            u = db.users.find_one({"_id": data["userId"], "teamId": actor.team_id}, {"name": 1})
            return {"who": u["name"] if u else "a member"}
    except Exception:  # noqa: BLE001
        log.exception("activity log: reading %s", name)
    return {}


def describe(ctx, name: str, data, result, pre: dict) -> tuple[str, str] | None:
    """The line for the activity log, and where it links to. None leaves the change out."""
    db, actor = ctx.db, ctx.actor
    d = data or {}
    if name == "invoices.create":
        return "Added an invoice", f"/invoices/{result}"
    if name in ("invoices.save", "invoices.confirm", "invoices.reopen"):
        label, link = _invoice(db, actor, d["id"])
        verb = {"invoices.save": "Saved", "invoices.confirm": "Confirmed", "invoices.reopen": "Reopened"}[name]
        return f"{verb} {label}", link
    if name == "invoices.discard":
        return f"Deleted {pre.get('label', ('an invoice', ''))[0]}", ""
    if name.startswith("suppliers."):
        what = {"suppliers.setWebsite": f"Set the website to {d.get('website') or 'none'}", "suppliers.setLogo": "Changed the logo", "suppliers.removeLogo": "Removed the logo"}[name]
        return f"{what} for supplier {d['key']}", f"/suppliers/{d['key']}"
    if name == "stock.fix":
        return "Fixed stock totals from the history", "/stock"
    if name == "receiving.createBatch":
        return f"Started batch “{d['name']}”", f"/receiving/{result}"
    if name == "receiving.linkBatch":
        label, link = _batch(db, actor, d["batchId"])
        return (f"Linked {label} to {_invoice(db, actor, d['invoiceId'])[0]}" if d.get("invoiceId") else f"Unlinked {label} from its invoice"), link
    if name == "receiving.addItem":
        label, link = _batch(db, actor, d["batchId"])
        return f"Added a box photo to {label}", link
    if name == "receiving.discardItem":
        label, link = _photo_batch(db, actor, d["photoId"])
        return f"Removed a box from {label}", link
    if name == "receiving.confirm":
        label, link = _photo_batch(db, actor, d["photoId"])
        return f"Received {_n(d['total'])} × {d['productCode']} in {label}", link
    if name == "receiving.void":
        label, link = _photo_batch(db, actor, d["photoId"])
        return f"Undid the receipt of {pre.get('what', 'a box')} in {label}. Reason: {d['reason']}", link
    if name == "challans.remove":
        return f"Removed {pre.get('label', 'a challan')} from Stockroom", ""
    if name == "challans.choose":
        what = {"trial": "a trial", "rts": "returned to store", "bill": "bill done", "other": "other"}[d["kind"]] + (f" ({d['note']})" if d["note"] else "")
        if len(d["ids"]) == 1:
            label, link = _challan(db, actor, d["ids"][0], "/stock/challans")
            return f"Set {label} as {what}", link
        return f"Set {result} challans as {what}", "/stock/challans"
    if name == "challans.recordReturn":
        label, link = _challan(db, actor, d["id"], "/stock/challans")
        return f"Took back {_units(d['items'])} from {label}", link
    if name == "challans.undoReturn":
        label, link = _challan(db, actor, d["id"], "/stock/challans")
        return f"Undid a return on {label}", link
    if name == "challans.undoSale":
        label, link = _challan(db, actor, d["id"], "/stock/challans")
        return f"Undid a sale on {label}", link
    if name == "challans.closeWithoutBill":
        if len(d["ids"]) == 1:
            label, link = _challan(db, actor, d["ids"][0], "/stock/challans")
            return f"Closed {label} as sold, without its bill", link
        return f"Closed {result} trials as sold, without their bills", "/dispatch/trials"
    if name == "bills.discard":
        return f"Deleted {pre.get('label', 'a bill')}", ""
    if name.startswith("bills."):
        label, link = _bill(db, actor, d["id"])
        if name == "bills.closeTrial":
            return f"Sold {_units(d['items'])} from {_challan(db, actor, d['challanId'])[0]} on {label}", link
        if name == "bills.confirm":
            return f"Dispatched {_units(d['items'])} on {label}", link
        verb = {
            "bills.save": "Checked",
            "bills.useForTrial": "Used for a trial:",
            "bills.dispatchRest": "To be dispatched on its own:",
            "bills.addPhoto": "Photographed products for",
            "bills.setPhoto": "Corrected a photo's quantities for",
            "bills.settleLabel": "Checked a label on a photo for",
            "bills.removePhoto": "Removed a photo from",
            "bills.undo": "Undid a dispatch of",
        }[name]
        return f"{verb} {label}", link
    if name == "dispatch.markSent":
        if len(d["challanIds"]) == 1:
            label, link = _challan(db, actor, d["challanIds"][0])
            return f"Marked {label} as already sent", link
        return f"Marked {result} challans as already sent", "/dispatch"
    if name.startswith("dispatch."):
        label, link = _challan(db, actor, d["challanId"])
        if name == "dispatch.addItem":
            return f"Packed {_n(d['qty'])} × {_product(db, actor, d['challanId'], d['key'])} for {label}", link
        if name == "dispatch.removeItem":
            return f"Took {_product(db, actor, d['challanId'], d['key'])} out of a box for {label}", link
        verb = {
            "dispatch.addPhoto": "Photographed products for",
            "dispatch.removePhoto": "Removed a packing photo from",
            "dispatch.addBox": "Added a box to",
            "dispatch.removeBox": "Removed a box from",
            "dispatch.confirm": "Confirmed packed, ready for dispatch:",
            "dispatch.undo": "Undid the dispatch of",
        }[name]
        return f"{verb} {label}", link
    if name == "auth.replaceInviteCode":
        return "Replaced the team invite code", "/team"
    if name == "auth.createEmailKey":
        return "Made a new email key for invoices by email", "/team"
    if name == "auth.turnOffEmail":
        return "Turned off invoices by email", "/team"
    if name == "team.resetCode":
        u = db.users.find_one({"_id": d["userId"], "teamId": actor.team_id}, {"name": 1})
        return f"Made a password reset code for {u['name'] if u else 'a member'}", "/team"
    if name == "team.block":
        u = db.users.find_one({"_id": d["userId"], "teamId": actor.team_id}, {"name": 1})
        return f"{'Blocked' if d['blocked'] else 'Unblocked'} {u['name'] if u else 'a member'}", "/team"
    if name == "team.remove":
        return f"Removed {pre.get('who', 'a member')} from the team", "/team"
    return f"Did {name}", ""


def record(ctx, name: str, data, result, pre: dict) -> None:
    """Writes the line for a change that just succeeded."""
    if not ctx.actor or name in SKIP:
        return
    try:
        found = describe(ctx, name, data, result, pre)
        if found:
            write(ctx.db, ctx.actor, name, found[0], found[1])
    except Exception:  # noqa: BLE001
        log.exception("activity log: %s", name)


def write(db, actor: Actor, action: str, text: str, link: str = "") -> None:
    try:
        db.activity.insert_one(
            {"teamId": actor.team_id, "at": now(), "userId": actor.user_id, "name": actor.name, "action": action, "text": text[:500], "link": link}
        )
    except Exception:  # noqa: BLE001
        log.exception("activity log: %s", action)


# ----------------------------------------------------------------- sign-ins


def device_of(agent: str) -> str:
    """A short name for the browser and phone, such as "Chrome on Android"."""
    a = agent or ""
    browser = next(
        (name for pattern, name in [(r"Edg/", "Edge"), (r"OPR/|Opera", "Opera"), (r"SamsungBrowser", "Samsung Internet"), (r"CriOS|Chrome/", "Chrome"), (r"FxiOS|Firefox/", "Firefox"), (r"Safari/", "Safari")] if re.search(pattern, a)),
        "A browser",
    )
    system = next(
        (name for pattern, name in [(r"Android", "Android"), (r"iPhone", "iPhone"), (r"iPad", "iPad"), (r"Windows", "Windows"), (r"Mac OS X|Macintosh", "Mac"), (r"Linux", "Linux")] if re.search(pattern, a)),
        "",
    )
    return f"{browser} on {system}" if system else browser


def sign_in_event(db, user: dict, event: str, ip: str, agent: str) -> None:
    """event: signed_in, wrong_password, blocked, signed_out, joined, password_changed, password_reset."""
    try:
        db.signins.insert_one(
            {"teamId": user["teamId"], "userId": user["_id"], "name": user["name"], "email": user["email"], "at": now(), "event": event, "ip": ip, "device": device_of(agent)}
        )
    except Exception:  # noqa: BLE001
        log.exception("sign-in log")


# ------------------------------------------------------------------- views


def _owner(actor: Actor) -> None:
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can see the activity log.")


def _day_range(day: str) -> tuple[datetime, datetime]:
    """An Indian calendar day as UTC times."""
    from datetime import timedelta, timezone

    start = datetime.fromisoformat(day).replace(tzinfo=timezone(timedelta(hours=5, minutes=30)))
    return start.astimezone(timezone.utc), (start + timedelta(days=1)).astimezone(timezone.utc)


def activity(db, actor: Actor, user_id: ObjectId | None, day: str | None, before_id: ObjectId | None) -> dict:
    _owner(actor)
    query: dict = {"teamId": actor.team_id}
    if user_id:
        query["userId"] = user_id
    if day:
        start, end = _day_range(day)
        query["at"] = {"$gte": start, "$lt": end}
    if before_id:
        query["_id"] = {"$lt": before_id}
    found = list(db.activity.find(query).sort("_id", -1).limit(PAGE + 1))
    shown = found[:PAGE]
    return {
        "entries": [{"id": str(e["_id"]), "at": iso(e["at"]), "userId": str(e["userId"]), "name": e["name"], "text": e["text"], "link": e.get("link", "")} for e in shown],
        "more": str(shown[-1]["_id"]) if len(found) > PAGE else None,
    }


def signins(db, actor: Actor, user_id: ObjectId | None, day: str | None) -> dict:
    _owner(actor)
    query: dict = {"teamId": actor.team_id}
    if user_id:
        query["userId"] = user_id
    if day:
        start, end = _day_range(day)
        query["at"] = {"$gte": start, "$lt": end}
    found = list(db.signins.find(query).sort("_id", -1).limit(300))
    return {
        "entries": [
            {"id": str(e["_id"]), "at": iso(e["at"]), "userId": str(e["userId"]), "name": e["name"], "email": e["email"], "event": e["event"], "ip": e["ip"], "device": e["device"]}
            for e in found
        ]
    }
