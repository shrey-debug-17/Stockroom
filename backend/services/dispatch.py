"""
Dispatch: the store packs a challan's goods and sends them. The worker photographs what is going
out, and for each photo adds the boxes in it and the products and quantities in each box. Every
tap is saved straight away, so nothing is lost if the phone locks or the page reloads.

Confirming is only allowed when what was packed matches the challan exactly, product by product.
That is when the goods leave stock (challans.apply_challan): stock goes down by what was packed,
which is kept on the challan, and a trial starts. Changing the register's quantities afterwards
doesn't move stock; the difference is shown, and the owner can undo the dispatch to pack it again.

Only challans whose goods still have to leave are packed: trials, and others a person said go out.
A challan the register shows as billed or returned has left already (challans.py).

Goods that left without being packed here (sent in a hurry, or before Stockroom was used) are
marked as already sent by the owner. Stock then follows the register's quantities.

One dispatch per challan, in the "dispatches" collection:
  {challanId, status: packing|confirmed, photos: [{id, fileId, boxes: [{id, items: [{key, model, qty}]}]}],
   started, updated, confirmed}
"""

from bson import ObjectId

from ..core import Actor, AppError, conflict, invalid, not_found, stamp, stamp_view
from ..rules.quantity import round_qty
from .challans import apply_challan, changes_since_dispatch, dispatch_state, is_held, packed_list, parsed_of, start_dispatch

SLACK = 1e-6
MAX_PHOTOS = 40
MAX_BOXES = 200


def _n(value: float) -> str:
    return f"{value:,.3f}".rstrip("0").rstrip(".")


def _challan(db, actor: Actor, challan_id: ObjectId, session=None) -> dict:
    start_dispatch(db, actor.team_id)
    c = db.challans.find_one({"_id": challan_id, "teamId": actor.team_id}, session=session)
    if not c:
        raise not_found("This challan isn't in Stockroom.")
    return c


def _open(db, actor: Actor, challan_id: ObjectId) -> dict:
    """The challan, ready to pack into. Starts its dispatch on the first photo."""
    c = _challan(db, actor, challan_id)
    _check_open(c)
    return c


def _check_open(c: dict) -> None:
    state = dispatch_state(c)
    if state == "dispatched":
        raise conflict("This challan was already dispatched.")
    if is_held(c):
        raise conflict("Nobody has said yet what this challan is. Choose that first, on the challan's page.")
    if state in ("register", "none"):
        why = {
            "remark": "The register says these goods have left already",
            "stay": "Nothing on this challan leaves the store",
            "document": "This challan is the return of another challan's goods",
        }
        d = c["dispatch"]
        raise conflict(f"{'This challan was marked as already sent' if d.get('marked') else why.get(d.get('because'), 'These goods went out when the register was uploaded')}, so there's nothing to pack.")


def _required(c: dict) -> list[dict]:
    """Each product on the challan once, in the register's order, with its total quantity."""
    out: dict[str, dict] = {}
    for line in c["lines"]:
        if line.get("dropped"):
            continue
        p = out.setdefault(line["key"], {"key": line["key"], "model": line["model"], "productKey": line.get("productKey"), "required": 0.0, "unclear": False})
        if line["qty"] is None:
            p["unclear"] = True
        else:
            p["required"] = round_qty(p["required"] + line["qty"])
    return list(out.values())


def _packed(d: dict | None) -> dict[str, float]:
    packed: dict[str, float] = {}
    for photo in (d or {}).get("photos", []):
        for box in photo["boxes"]:
            for item in box["items"]:
                packed[item["key"]] = round_qty(packed.get(item["key"], 0) + item["qty"])
    return packed


def _problems(c: dict, d: dict | None) -> list[str]:
    """Why the dispatch can't be confirmed yet. Empty when it can."""
    if not d or not d["photos"]:
        return ["Photograph the products going out."]
    problems: list[str] = []
    boxes = 0
    for i, photo in enumerate(d["photos"], start=1):
        if not photo["boxes"]:
            problems.append(f"Photo {i} has no boxes. Add its boxes, or remove the photo.")
        for j, box in enumerate(photo["boxes"], start=1):
            boxes += 1
            if not box["items"]:
                problems.append(f"Box {j} in photo {i} is empty. Add its products, or remove the box.")
    packed = {p["key"]: p for p in packed_list(c, d)}
    for p in _required(c):
        got = packed.pop(p["key"], {"qty": 0})["qty"]
        if p["unclear"]:
            problems.append(f"{p['model']} has no quantity in the register. Fix the sheet and upload it again.")
        elif got < p["required"] - SLACK:
            problems.append(f"{p['model']}: {_n(got)} of {_n(p['required'])} packed. {_n(p['required'] - got)} more to pack.")
        elif got > p["required"] + SLACK:
            problems.append(f"{p['model']}: {_n(got - p['required'])} more than the challan. Take {_n(got - p['required'])} out.")
    # The register can change while a challan is being packed.
    for p in packed.values():
        problems.append(f"{p['model']}: {_n(p['qty'])} packed, but it isn't on this challan any more. Take it out of its box.")
    if boxes == 0 and not problems:
        problems.append("Add the boxes in the photo.")
    return problems


def get_dispatch(db, actor: Actor, challan_id: ObjectId) -> dict:
    c = _challan(db, actor, challan_id)
    d = db.dispatches.find_one({"teamId": actor.team_id, "challanId": challan_id})
    packed = _packed(d)
    keys = [p["productKey"] for p in _required(c) if p["productKey"]]
    names = {p["key"]: p["name"] for p in db.products.find({"teamId": actor.team_id, "key": {"$in": keys}}, {"key": 1, "name": 1})}
    model = {l["key"]: l["model"] for l in c["lines"]}
    file_ids = [ph["fileId"] for ph in (d or {}).get("photos", [])]
    removed = {f["_id"] for f in db.files.find({"_id": {"$in": file_ids}, "removedAt": {"$exists": True}}, {"_id": 1})}
    state = dispatch_state(c)
    problems = _problems(c, d) if state in ("waiting", "packing") else []
    return {
        "challanId": str(challan_id),
        "state": state,
        "products": [
            {
                "key": p["key"],
                "model": p["model"],
                "name": names.get(p["productKey"], "") if p["productKey"] else "",
                "required": None if p["unclear"] else p["required"],
                "packed": packed.get(p["key"], 0),
            }
            for p in _required(c)
        ],
        "photos": [
            {
                "id": str(ph["id"]),
                "fileId": str(ph["fileId"]),
                "removed": ph["fileId"] in removed,
                "boxes": [
                    {"id": str(b["id"]), "items": [{"key": i["key"], "model": model.get(i["key"]) or i.get("model") or i["key"], "qty": i["qty"]} for i in b["items"]]}
                    for b in ph["boxes"]
                ],
            }
            for ph in (d or {}).get("photos", [])
        ],
        "problems": problems,
        "ready": state in ("waiting", "packing") and not problems,
        "started": stamp_view(d["started"]) if d else None,
        "undone": [{"confirmed": stamp_view(u["confirmed"]), "by": stamp_view(u["by"])} for u in (d or {}).get("undone", [])],
        "confirmed": stamp_view(d["confirmed"]) if d and d.get("confirmed") else None,
        "trial": bool(c.get("trial")),
        # The register already says how it ended, while the packing was never confirmed.
        "said": next((k for k in ("bill", "rts") if state == "packing" and c.get("kind") == k), ""),
        "changes": changes_since_dispatch(c),
        "markedSent": stamp_view(c["dispatch"]["at"]) if state == "register" and c["dispatch"].get("marked") else None,
    }


def _change(db, actor: Actor, challan_id: ObjectId, query: dict, update: dict, missing: str, **options) -> None:
    """One saved change to a dispatch still being packed."""
    result = db.dispatches.update_one(
        {"teamId": actor.team_id, "challanId": challan_id, "status": "packing", **query},
        {**update, "$set": {**update.get("$set", {}), "updated": stamp(actor)}},
        **options,
    )
    if result.matched_count == 0:
        if db.dispatches.find_one({"teamId": actor.team_id, "challanId": challan_id, "status": "confirmed"}, {"_id": 1}):
            raise conflict("This challan was already dispatched.")
        raise not_found(missing)


def add_photo(db, actor: Actor, challan_id: ObjectId, file_id: ObjectId) -> str:
    c = _open(db, actor, challan_id)
    file = db.files.find_one({"_id": file_id, "teamId": actor.team_id, "removedAt": {"$exists": False}})
    if not file:
        raise not_found("The uploaded photo wasn't found. Take it again.")
    if not file["mime"].startswith("image/"):
        raise invalid("Dispatch photos must be images, not PDFs.")
    at = stamp(actor)
    # The first photo starts the dispatch; the challan then shows it's being packed.
    db.dispatches.update_one(
        {"teamId": actor.team_id, "challanId": challan_id},
        {"$setOnInsert": {"_id": ObjectId(), "status": "packing", "photos": [], "started": at, "updated": at}},
        upsert=True,
    )
    db.challans.update_one({"_id": c["_id"], "dispatch": {"$exists": False}}, {"$set": {"dispatch": {"by": "dispatch", "status": "packing", "at": at}}})
    photo_id = ObjectId()
    _change(
        db, actor, challan_id, {f"photos.{MAX_PHOTOS - 1}": {"$exists": False}},
        {"$push": {"photos": {"id": photo_id, "fileId": file["_id"], "boxes": []}}},
        f"A dispatch can hold {MAX_PHOTOS} photos at most.",
    )
    return str(photo_id)


def remove_photo(db, actor: Actor, challan_id: ObjectId, photo_id: ObjectId) -> None:
    _change(db, actor, challan_id, {"photos.id": photo_id}, {"$pull": {"photos": {"id": photo_id}}}, "That photo was already removed.")


def add_box(db, actor: Actor, challan_id: ObjectId, photo_id: ObjectId) -> str:
    d = db.dispatches.find_one({"teamId": actor.team_id, "challanId": challan_id}, {"photos.boxes.id": 1})
    if d and sum(len(p["boxes"]) for p in d["photos"]) >= MAX_BOXES:
        raise invalid(f"A dispatch can hold {MAX_BOXES} boxes at most.")
    box_id = ObjectId()
    _change(
        db, actor, challan_id, {"photos.id": photo_id},
        {"$push": {"photos.$[p].boxes": {"id": box_id, "items": []}}},
        "That photo was removed. Reload the page.",
        array_filters=[{"p.id": photo_id}],
    )
    return str(box_id)


def remove_box(db, actor: Actor, challan_id: ObjectId, photo_id: ObjectId, box_id: ObjectId) -> None:
    _change(
        db, actor, challan_id, {"photos": {"$elemMatch": {"id": photo_id, "boxes.id": box_id}}},
        {"$pull": {"photos.$[p].boxes": {"id": box_id}}},
        "That box was already removed.",
        array_filters=[{"p.id": photo_id}],
    )


def add_item(db, actor: Actor, challan_id: ObjectId, photo_id: ObjectId, box_id: ObjectId, key: str, qty: float) -> None:
    """Adds units of one of the challan's products to a box. Adding a product again adds to it."""
    c = _open(db, actor, challan_id)
    line = next((l for l in c["lines"] if l["key"] == key), None)
    if not line:
        raise invalid("Only products on this challan can be dispatched with it.")
    qty = round_qty(qty)
    if qty <= 0:
        raise invalid("Enter how many are in the box.")
    where = {"photos": {"$elemMatch": {"id": photo_id, "boxes.id": box_id}}}
    filters = [{"p.id": photo_id}, {"b.id": box_id}]
    # Already in this box: the quantity goes up. Otherwise it's added to the box.
    in_box = {"photos": {"$elemMatch": {"id": photo_id, "boxes": {"$elemMatch": {"id": box_id, "items.key": key}}}}}
    result = db.dispatches.update_one(
        {"teamId": actor.team_id, "challanId": challan_id, "status": "packing", **in_box},
        {"$inc": {"photos.$[p].boxes.$[b].items.$[i].qty": qty}, "$set": {"updated": stamp(actor)}},
        array_filters=[*filters, {"i.key": key}],
    )
    if result.matched_count:
        return
    _change(
        db, actor, challan_id, where,
        {"$push": {"photos.$[p].boxes.$[b].items": {"key": key, "model": line["model"], "qty": qty}}},
        "That box was removed. Reload the page.",
        array_filters=filters,
    )


def remove_item(db, actor: Actor, challan_id: ObjectId, photo_id: ObjectId, box_id: ObjectId, key: str) -> None:
    _change(
        db, actor, challan_id, {"photos": {"$elemMatch": {"id": photo_id, "boxes.id": box_id}}},
        {"$pull": {"photos.$[p].boxes.$[b].items": {"key": key}}},
        "That box was removed. Reload the page.",
        array_filters=[{"p.id": photo_id}, {"b.id": box_id}],
    )


def confirm(db, actor: Actor, challan_id: ObjectId) -> None:
    """Checks the packing against the challan once more, then takes the challan's goods out of stock."""
    _open(db, actor, challan_id)
    at = stamp(actor)

    def work(session) -> None:
        c = _challan(db, actor, challan_id, session)
        _check_open(c)
        d = db.dispatches.find_one({"teamId": actor.team_id, "challanId": challan_id}, session=session)
        problems = _problems(c, d)
        if problems:
            raise conflict(problems[0] if len(problems) == 1 else f"{problems[0]} And {len(problems) - 1} more to fix.")
        db.dispatches.update_one({"_id": d["_id"]}, {"$set": {"status": "confirmed", "confirmed": at, "updated": at}}, session=session)
        db.challans.update_one(
            {"_id": c["_id"]}, {"$set": {"dispatch": {"by": "dispatch", "status": "confirmed", "id": d["_id"], "at": at, "packed": packed_list(c, d)}}}, session=session
        )
        # A fresh id for each confirm, so confirming again after an undo is its own stock event.
        apply_challan(db, session, actor, at, parsed_of(c), ObjectId(), from_upload=False)

    db.transaction(work)


def mark_sent(db, actor: Actor, challan_ids: list[ObjectId]) -> int:
    """
    For the owner: these challans' goods left without being packed here. Stock follows the
    register's quantities from now on, for products received on or before the challan's date.
    """
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can mark a challan as already sent.")
    start_dispatch(db, actor.team_id)
    at = stamp(actor)
    marked = 0
    for challan_id in dict.fromkeys(challan_ids):

        def work(session, challan_id=challan_id) -> bool:
            c = db.challans.find_one({"_id": challan_id, "teamId": actor.team_id}, session=session)
            if not c or dispatch_state(c) not in ("waiting", "packing"):
                return False
            db.challans.update_one({"_id": c["_id"]}, {"$set": {"dispatch": {"by": "register", "marked": True, "at": at}}}, session=session)
            db.dispatches.delete_one({"teamId": actor.team_id, "challanId": challan_id, "status": "packing"}, session=session)
            apply_challan(db, session, actor, at, parsed_of(c), ObjectId(), from_upload=False)
            return True

        marked += db.transaction(work)
    if not marked:
        raise conflict("These challans were already dispatched or marked.")
    return marked


def undo(db, actor: Actor, challan_id: ObjectId) -> None:
    """
    For the owner, when a dispatch was confirmed or marked as sent by mistake: the goods go back
    into stock and the dispatch is open again with its photos and boxes, to fix and confirm again.
    Each undo is kept on the dispatch, and shows in each product's stock history.
    """
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can undo a dispatch.")
    at = stamp(actor)

    def work(session) -> None:
        c = _challan(db, actor, challan_id, session)
        marked = dispatch_state(c) == "register" and c["dispatch"].get("marked")
        if dispatch_state(c) != "dispatched" and not marked:
            raise conflict("This challan isn't dispatched, so there's nothing to undo.")
        if c.get("sales"):
            raise conflict("A bill was closed against these goods. Undo that first.")
        if any(r["how"] != "register" for r in c.get("returns", [])):
            raise conflict("Some of these goods already came back. Undo that return first.")
        if marked and c.get("kind") in ("bill", "rts"):
            raise conflict("The register says these goods have left. Correct its remark, or change what the challan is.")
        if marked:
            db.challans.update_one({"_id": c["_id"]}, {"$unset": {"dispatch": ""}}, session=session)
        else:
            d = db.dispatches.find_one({"teamId": actor.team_id, "challanId": challan_id}, session=session)
            db.dispatches.update_one(
                {"_id": d["_id"]},
                {"$set": {"status": "packing", "updated": at}, "$unset": {"confirmed": ""}, "$push": {"undone": {"confirmed": d["confirmed"], "by": at}}},
                session=session,
            )
            db.challans.update_one({"_id": c["_id"]}, {"$set": {"dispatch": {"by": "dispatch", "status": "packing", "at": at}}}, session=session)
        fresh = db.challans.find_one({"_id": c["_id"]}, session=session)
        apply_challan(db, session, actor, at, parsed_of(fresh), ObjectId(), from_upload=False, kind="dispatch_undone")

    db.transaction(work)
