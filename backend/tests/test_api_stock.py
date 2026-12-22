"""The rules that keep stock right: corrections, returns, and people acting at the same moment."""

import random
from datetime import timedelta

import pytest
from bson import ObjectId

from backend.core import now

from .conftest import Refused, confirmed_invoice, dispatch, item, png, receive, today


def on_hand(p) -> dict[str, float]:
    return {r["code"] or r["name"]: r["onHand"] for r in p.call("stock.list")["products"]}


def challan_ids(p) -> dict[str, str]:
    return {c["number"]: c["id"] for c in p.call("challans.list")["challans"]}


def correct(p, invoice: dict, **change) -> dict:
    """Reopens an invoice, changes its first line or its header, and confirms it again."""
    p.call("invoices.reopen", id=invoice["id"])
    open_ = p.call("invoices.get", id=invoice["id"])
    lines = [{k: l[k] for k in ("id", "productCode", "description", "orderedQty")} for l in open_["lines"]]
    lines[0].update({k: v for k, v in change.items() if k in lines[0]})
    header = {k: change.get(k, open_[k]) for k in ("supplier", "invoiceNumber", "invoiceDate")}
    p.call("invoices.confirm", id=invoice["id"], version=open_["version"], lines=lines, **header)
    return p.call("invoices.get", id=invoice["id"])


def test_correcting_a_products_code_moves_the_units_already_received(server):
    owner, _ = server.team()
    invoice = confirmed_invoice(owner, "FIX-1", [{"productCode": "WRONG-77", "description": "", "orderedQty": 20}, {"productCode": "OTHER-5", "description": "", "orderedQty": 5}])
    first, second = receive(owner, invoice), receive(owner, invoice, total=5, unitsPerBox=5)
    receive(owner, invoice, line=1, total=5, unitsPerBox=5)
    assert on_hand(owner) == {"WRONG-77": 15, "OTHER-5": 5}
    correct(owner, invoice, productCode="RIGHT-88")
    assert on_hand(owner) == {"WRONG-77": 0, "RIGHT-88": 15, "OTHER-5": 5}
    assert owner.call("stock.check") == {"ok": True, "problems": [], "receipts": 3, "products": 3, "unsynced": 0}
    right = next(r["key"] for r in owner.call("stock.list")["products"] if r["code"] == "RIGHT-88")
    wrong = next(r["key"] for r in owner.call("stock.list")["products"] if r["code"] == "WRONG-77")
    assert [m["kind"] for m in owner.call("stock.product", key=wrong)["moves"]].count("receipt_voided") == 2
    # A challan with the right code finds them.
    owner.register([f"{today()},F-1,ACME,RIGHT-88,,4,BILL DONE,RAVI", f"{today()},F-2,ACME,WRONG-77,,1,BILL DONE,RAVI"])
    dispatch(owner, challan_ids(owner)["F-1"])
    assert on_hand(owner)["RIGHT-88"] == 11
    # Undoing a receipt takes its units out of the product they are now under.
    owner.call("receiving.void", photoId=second, reason="Wrong box")
    assert on_hand(owner) == {"WRONG-77": 0, "RIGHT-88": 6, "OTHER-5": 5}
    # Once some are gone, the line can't be made another product again, and nothing is changed.
    owner.call("invoices.reopen", id=invoice["id"])
    draft = owner.call("invoices.get", id=invoice["id"])
    lines = [{**{k: l[k] for k in ("id", "productCode", "description", "orderedQty")}} for l in draft["lines"]]
    lines[0]["productCode"] = "THIRD-99"
    form = {k: draft[k] for k in ("id", "version", "supplier", "invoiceNumber", "invoiceDate")}
    with pytest.raises(Refused, match="received as RIGHT-88 have already gone out"):
        owner.call("invoices.confirm", **form, lines=lines)
    assert owner.call("invoices.get", id=invoice["id"])["status"] == "draft"
    assert on_hand(owner) == {"WRONG-77": 0, "RIGHT-88": 6, "OTHER-5": 5}
    lines[0]["productCode"] = "RIGHT-88"
    owner.call("invoices.confirm", **form, lines=lines)
    # Rebuilding everything from the records ends in the same place.
    from backend.services.upgrade import rebuild_stock

    rebuild_stock(server.db, server.db.invoices.find_one({"_id": ObjectId(invoice["id"])})["teamId"])
    assert {k: v for k, v in on_hand(owner).items() if v} == {"RIGHT-88": 6, "OTHER-5": 5}
    assert owner.call("stock.check")["ok"]
    assert first


def test_correcting_a_suppliers_name_corrects_it_in_stock(server):
    owner, _ = server.team()
    invoice = confirmed_invoice(owner, "NAME-1", supplier="Autonlcs Automatlon")
    receive(owner, invoice)
    correct(owner, invoice, supplier="Autonics Automation")
    row = owner.call("stock.list")["products"][0]
    assert (row["supplier"], row["otherSuppliers"], row["onHand"]) == ("Autonics Automation", 0, 10)
    assert owner.call("stock.product", key=row["key"])["moves"][0]["party"] == "Autonics Automation"
    # The same product from a second supplier is counted with it.
    other = confirmed_invoice(owner, "NAME-2", supplier="Glorious Electronics")
    receive(owner, other)
    row = owner.call("stock.list")["products"][0]
    assert (row["supplier"], row["otherSuppliers"], row["onHand"]) == ("Glorious Electronics", 1, 20)


def test_a_product_without_a_code_is_found_by_its_name(server):
    owner, _ = server.team()
    invoice = confirmed_invoice(owner, "CODELESS-1", [{"productCode": "", "description": "CLEANING LIQUID 99%", "orderedQty": 20}])
    receive(owner, invoice)
    row = owner.call("stock.list")["products"][0]
    assert row["name"] == "CLEANING LIQUID 99%" and owner.call("stock.product", key=row["key"])["onHand"] == 10
    owner.register([f"{today()},N-1,ACME,Cleaning Liquid 99%,,3,BILL DONE,RAVI"])
    dispatch(owner, challan_ids(owner)["N-1"])
    assert owner.call("stock.product", key=row["key"])["onHand"] == 7


def test_suppliers_named_in_another_script_are_told_apart(server):
    owner, _ = server.team()
    confirmed_invoice(owner, "101", supplier="શ્રી ગણેશ ટ્રેડર્સ")
    confirmed_invoice(owner, "101", supplier="राम इलेक्ट्रिकल्स")  # the same number from someone else
    with pytest.raises(Refused, match="already confirmed"):
        confirmed_invoice(owner, "101", supplier="શ્રી ગણેશ ટ્રેડર્સ")
    companies = [c for c in owner.call("suppliers.list") if c["key"] != "unknown"]  # the refused copy is still a draft
    assert sorted(c["name"] for c in companies) == sorted(["શ્રી ગણેશ ટ્રેડર્સ", "राम इलेक्ट्रिकल्स"])
    for c in companies:
        assert owner.call("suppliers.get", key=c["key"])["invoiceCount"] == 1


def test_goods_sent_before_the_first_receipt_are_not_taken_out(server):
    """Dispatched in the morning from old shelves, first received in the afternoon of the same day."""
    owner, _ = server.team()
    owner.register([f"{today()},B-1,ACME,B2PB-B1D,,4,BILL DONE,RAVI"])
    dispatch(owner, challan_ids(owner)["B-1"])
    receive(owner, confirmed_invoice(owner, "LATER-1"))
    owner.register([f"{today()},B-1,ACME LIMITED,B2PB-B1D,,4,BILL DONE,RAVI"])  # any later upload
    assert on_hand(owner) == {"B2PB-B1D": 10}
    assert owner.call("challans.get", id=challan_ids(owner)["B-1"])["lines"][0]["stock"] == "before-stock"


def test_old_dispatches_are_carried_over_to_the_new_rules(server):
    """A challan dispatched before the packed quantities were kept on it."""
    from backend.services.challans import remember_what_was_packed

    owner, _ = server.team()
    receive(owner, confirmed_invoice(owner, "CARRY-1"))
    owner.register([f"{today()},C-1,ACME,B2PB-B1D,,4,BILL DONE,RAVI"])
    id = challan_ids(owner)["C-1"]
    dispatch(owner, id)
    before = on_hand(owner)
    server.db.challans.update_one({"_id": ObjectId(id)}, {"$unset": {"dispatch.packed": ""}})
    assert remember_what_was_packed(server.db) == 1 and remember_what_was_packed(server.db) == 0
    assert on_hand(owner) == before
    assert owner.register([f"{today()},C-1,ACME,B2PB-B1D,,4,BILL DONE,RAVI"]).json()["unchanged"] == 1
    owner.register([f"{today()},C-1,ACME,B2PB-B1D,,9,BILL DONE,RAVI"])
    assert on_hand(owner) == before and owner.call("challans.list")["challans"][0]["changed"]


# --------------------------------------------------------- at the same moment


def test_removing_an_item_while_it_is_confirmed(server, together):
    """Either it is counted and stays, or it is removed and isn't counted. Never counted and gone."""
    owner, member = server.team()
    invoice = confirmed_invoice(owner, "RACE-1", [{"productCode": "B2PB-B1D", "description": "", "orderedQty": 1000}])
    batch = owner.call("receiving.createBatch", name="Dock", invoiceId=invoice["id"])
    for _ in range(12):
        photo = owner.call("receiving.addItem", batchId=batch, fileId=None)
        together(
            lambda: owner.call("receiving.confirm", **item(photo, invoice["lines"][0]["id"]), acceptDuplicate=False),
            lambda: member.call("receiving.discardItem", photoId=photo),
        )
    items = owner.call("receiving.batch", id=batch)["items"]
    assert all(i["receipt"] for i in items)
    counted = 10 * len(items)
    assert on_hand(owner).get("B2PB-B1D", 0) == counted
    assert owner.call("invoices.get", id=invoice["id"])["lines"][0]["balance"]["received"] == counted
    assert owner.call("stock.check")["ok"]


def test_moving_a_delivery_to_another_invoice_while_it_is_counted(server, together):
    owner, member = server.team()
    one, two = confirmed_invoice(owner, "MOVE-1"), confirmed_invoice(owner, "MOVE-2")
    for _ in range(10):
        batch = owner.call("receiving.createBatch", name="Dock", invoiceId=one["id"])
        photo = owner.call("receiving.addItem", batchId=batch, fileId=None)
        together(
            lambda: owner.call("receiving.confirm", **item(photo, one["lines"][0]["id"]), acceptDuplicate=False),
            lambda: member.call("receiving.linkBatch", batchId=batch, invoiceId=two["id"]),
        )
        seen = owner.call("receiving.batch", id=batch)
        # A counted item is always in a delivery of the invoice it was counted against.
        assert seen["invoice"]["id"] == (one["id"] if seen["items"][0]["receipt"] else two["id"])
    assert owner.call("stock.check")["ok"]


def test_deleting_an_invoice_while_a_delivery_is_started_for_it(server, together):
    owner, member = server.team()
    for _ in range(12):
        draft = owner.call("invoices.create", fileId=None)
        gone, batch = together(lambda: owner.call("invoices.discard", id=draft), lambda: member.call("receiving.createBatch", name="Dock", invoiceId=draft))
        assert isinstance(gone, Refused) != isinstance(batch, Refused), (gone, batch)
        if not isinstance(batch, Refused):
            assert owner.call("receiving.batch", id=batch)["invoice"]["id"] == draft


def test_a_delivery_of_a_deleted_invoice_still_opens(server):
    """Such a pair could be made before, and the delivery's page then never opened again."""
    owner, _ = server.team()
    draft = owner.call("invoices.create", fileId=None)
    batch = owner.call("receiving.createBatch", name="Dock", invoiceId=draft)
    server.db.invoices.update_one({"_id": ObjectId(draft)}, {"$set": {"status": "discarded"}})
    photo = owner.call("receiving.addItem", batchId=batch, fileId=None)
    owner.call("receiving.applyReading", photoId=photo, text="Model B2PB-B1D", barcode="")
    assert owner.call("receiving.batch", id=batch)["invoice"] is None
    invoice = confirmed_invoice(owner, "AGAIN-1")
    owner.call("receiving.linkBatch", batchId=batch, invoiceId=invoice["id"])
    owner.call("receiving.confirm", **item(photo, invoice["lines"][0]["id"]), acceptDuplicate=False)
    assert on_hand(owner) == {"B2PB-B1D": 10}


def test_two_people_filling_the_last_units_of_a_line(server, together):
    """One product on two lines: every unit ordered is filled once before anything counts as too many."""
    owner, member = server.team()
    invoice = confirmed_invoice(owner, "FILL-1", [{"productCode": "B2PB-B1D", "description": "", "orderedQty": 10}, {"productCode": "B2PB-B1D", "description": "", "orderedQty": 10}])
    batch = owner.call("receiving.createBatch", name="Dock", invoiceId=invoice["id"])
    photos = [owner.call("receiving.addItem", batchId=batch, fileId=None) for _ in range(4)]
    line = invoice["lines"][0]["id"]
    together(*[lambda ph=ph, who=who: who.call("receiving.confirm", **item(ph, line, total=5, unitsPerBox=5), acceptDuplicate=False) for ph, who in zip(photos, [owner, member] * 2)])
    balances = [l["balance"] for l in owner.call("invoices.get", id=invoice["id"])["lines"]]
    assert [(b["received"], b["excess"]) for b in balances] == [(10, 0), (10, 0)]


def test_confirming_undoing_and_packing_at_the_same_moment(server, together):
    owner, member = server.team()
    invoice = confirmed_invoice(owner, "MIX-1", [{"productCode": "B2PB-B1D", "description": "", "orderedQty": 1000}])
    photo = receive(owner, invoice)
    # Undone five times at once: once.
    results = together(*[lambda: owner.call("receiving.void", photoId=photo, reason="x")] * 5)
    assert all(r is None for r in results) and on_hand(owner) == {"B2PB-B1D": 0}
    owner.call("receiving.confirm", **item(photo, invoice["lines"][0]["id"]), acceptDuplicate=False)
    # A dispatch confirmed twice, while someone adds one more to the box: it goes out once, as checked.
    for n in range(6):
        owner.register([f"{today()},P-{n},ACME,B2PB-B1D,,1,BILL DONE,RAVI"])
        id = challan_ids(owner)[f"P-{n}"]
        ph = owner.call("dispatch.addPhoto", challanId=id, fileId=owner.upload(png(n)))
        box = owner.call("dispatch.addBox", challanId=id, photoId=ph)
        key = owner.call("dispatch.get", challanId=id)["products"][0]["key"]
        owner.call("dispatch.addItem", challanId=id, photoId=ph, boxId=box, key=key, qty=1)
        together(
            lambda: owner.call("dispatch.confirm", challanId=id),
            lambda: member.call("dispatch.confirm", challanId=id),
            lambda: member.call("dispatch.addItem", challanId=id, photoId=ph, boxId=box, key=key, qty=1),
        )
        d = owner.call("dispatch.get", challanId=id)
        assert d["products"][0]["packed"] == (1 if d["state"] == "dispatched" else 2)
    sent = sum(c["dispatch"] == "dispatched" for c in owner.call("challans.list")["challans"])
    assert on_hand(owner) == {"B2PB-B1D": 10 - sent}
    # Undone and marked at once: one of them wins, and stock agrees with it.
    dispatched = [c["id"] for c in owner.call("challans.list")["challans"] if c["dispatch"] == "dispatched"]
    for id in dispatched:
        together(lambda: owner.call("dispatch.undo", challanId=id), lambda: owner.call("dispatch.markSent", challanIds=[id]), lambda: owner.call("dispatch.undo", challanId=id))
    out = sum(c["out"] for c in owner.call("challans.list")["challans"])
    assert on_hand(owner) == {"B2PB-B1D": 10 - out}
    assert owner.call("stock.check")["ok"]


def test_the_register_uploaded_by_several_people_at_once(server, together):
    owner, member = server.team()
    receive(owner, confirmed_invoice(owner, "REG-1"))
    rows = [f"{today()},R-{n},ACME,B2PB-B1D,,1,BILL DONE,RAVI" for n in range(30)]
    results = together(*[lambda who=who: who.register(rows).status_code for who in (owner, member) * 3])
    assert results == [200] * 6
    assert len(owner.call("challans.list")["challans"]) == 30


def test_a_new_teams_stock_is_not_rebuilt_when_the_server_starts_again(server):
    """It was: every new team's stock was deleted and built again at the next start, with wrong numbers on screen meanwhile."""
    from backend.services.upgrade import upgrade_stock

    owner, _ = server.team()
    invoice = confirmed_invoice(owner, "START-1", [{"productCode": "KEEP-10", "description": "", "orderedQty": 50}])
    receive(owner, invoice, total=30, unitsPerBox=30)
    owner.call("receiving.void", photoId=receive(owner, invoice, total=5, unitsPerBox=5), reason="Wrong box")
    team = server.db.users.find_one({"email": owner.email})["teamId"]
    before = list(server.db.stock_moves.find({"teamId": team}).sort("_id", 1))
    assert len(before) == 3
    assert upgrade_stock(server.db) == []
    assert list(server.db.stock_moves.find({"teamId": team}).sort("_id", 1)) == before
    # A team whose stock was built by older rules is still brought up to date, once.
    server.db.teams.update_one({"_id": team}, {"$set": {"stockVersion": 1}})
    assert upgrade_stock(server.db) == ["1 receipts, 0 challans"]
    assert upgrade_stock(server.db) == []
    assert on_hand(owner) == {"KEEP-10": 30}


def test_people_working_while_stock_is_rebuilt(server, together):
    from backend.services.upgrade import rebuild_stock

    owner, member = server.team()
    invoice = confirmed_invoice(owner, "BUSY-1", [{"productCode": "BUSY-10", "description": "", "orderedQty": 900}])
    photos = [receive(owner, invoice, total=10, unitsPerBox=10) for _ in range(25)]
    owner.register([f"{today()},B-{n},ACME,BUSY-10,,2,BILL DONE,RAVI" for n in range(12)])
    ids = challan_ids(owner)
    for n in range(4):
        dispatch(owner, ids[f"B-{n}"])
    team = server.db.users.find_one({"email": owner.email})["teamId"]

    def count_more():
        return [receive(member, invoice, total=10, unitsPerBox=10) for _ in range(6)]

    def send_more():
        for n in range(4, 9):
            dispatch(member, ids[f"B-{n}"])

    def undo_one():
        owner.call("dispatch.undo", challanId=ids["B-0"])
        owner.call("receiving.void", photoId=photos[0], reason="Wrong box")

    def upload_again():
        for qty in (3, 2):
            owner.register([f"{today()},B-11,ACME,BUSY-10,,{qty},BILL DONE,RAVI"])

    results = together(lambda: rebuild_stock(server.db, team), count_more, send_more, undo_one, upload_again)
    assert not [r for r in results if isinstance(r, Exception)], results
    check = owner.call("stock.check")
    assert check["ok"], check["problems"]
    assert on_hand(owner) == {"BUSY-10": (25 + 6 - 1) * 10 - (4 + 5 - 1) * 2}


# -------------------------------------------------------------- long random use


@pytest.mark.parametrize("seed", range(4))
def test_a_long_run_of_random_work_keeps_stock_right(server, seed):
    """
    Hundreds of steps in a random order: receiving, undoing, correcting, uploading, packing,
    undoing dispatches, marking, removing. After each kind of step stock must equal what a simple
    count of the records gives, and the app's own check must agree.
    """
    rnd = random.Random(seed)
    owner, member = server.team()
    codes = ["ALPHA-100", "BRAVO-200", "CHARLIE-300"]
    invoices = {}
    counted: dict[str, tuple[str, int, float]] = {}  # photo: (invoice, line, units)
    challans: dict[str, dict] = {}  # number: {rows, status, state, packed}
    for n in range(3):
        invoices[n] = confirmed_invoice(owner, f"RND-{seed}-{n}", [{"productCode": c, "description": "", "orderedQty": 500} for c in codes])

    def model() -> dict[str, float]:
        out: dict[str, float] = {}
        for n, line, qty in counted.values():
            code = invoices[n]["lines"][line]["productCode"]
            out[code] = out.get(code, 0) + qty
        for c in challans.values():
            took = c["packed"] if c["state"] == "dispatched" else c["rows"] if c["state"] == "register" else {}
            if c["status"] != "FOR TRIAL":
                for code, qty in took.items():
                    if code in out or code in seen:
                        out[code] = out.get(code, 0) - qty
        return {k: v for k, v in out.items() if v}

    seen: set[str] = set()

    def upload() -> None:
        rows = [f"{today()},{number},ACME,{code},,{qty},{c['status']},RAVI" for number, c in challans.items() for code, qty in c["rows"].items()]
        response = owner.register(rows)
        assert response.status_code == 200, response.text

    for n in invoices:  # every product is in stock before the first challan
        for line in range(3):
            photo = receive(owner, invoices[n], line, total=20, unitsPerBox=20)
            counted[photo] = (n, line, 20)
            seen.add(codes[line])

    for step in range(120):
        who = rnd.choice([owner, member])
        action = rnd.choice(["receive", "receive", "void", "again", "challan", "edit", "pack", "pack", "undo", "mark", "remove", "status"])
        ids = challan_ids(owner)
        pick = lambda states: next((k for k in rnd.sample(list(challans), len(challans)) if challans[k]["state"] in states), None)  # noqa: E731
        if action == "receive":
            n, line, qty = rnd.choice(list(invoices)), rnd.randrange(3), rnd.randint(1, 30)
            counted[receive(who, invoices[n], line, total=qty, unitsPerBox=qty)] = (n, line, qty)
        elif action == "void" and counted:
            photo = rnd.choice(list(counted))
            try:
                who.call("receiving.void", photoId=photo, reason="random")
                counted.pop(photo)
            except Refused as refused:
                assert "still free in stock" in refused.message
        elif action == "again":
            n = rnd.choice(list(invoices))
            invoices[n] = correct(who, invoices[n], orderedQty=rnd.randint(1, 900))
        elif action == "challan":
            challans[f"Z{seed}-{step}"] = {"rows": {c: rnd.randint(1, 5) for c in rnd.sample(codes, rnd.randint(1, 3))}, "status": rnd.choice(["BILL DONE", "", "FOR TRIAL"]), "state": "waiting", "packed": {}}
            upload()
        elif action == "edit" and challans:
            c = challans[rnd.choice(list(challans))]
            c["rows"][rnd.choice(list(c["rows"]))] = rnd.randint(1, 5)
            upload()
        elif action == "status" and challans:
            c = challans[rnd.choice(list(challans))]
            if c["status"] == "FOR TRIAL":
                c["status"] = "BILL DONE"
                upload()
        elif action == "pack" and (number := pick(["waiting"])):
            dispatch(who, ids[number])
            challans[number] |= {"state": "dispatched", "packed": dict(challans[number]["rows"])}
        elif action == "undo" and (number := pick(["dispatched", "register"])):
            owner.call("dispatch.undo", challanId=ids[number])
            # Its photos and boxes stay; they are cleared so that it can be packed afresh.
            for ph in owner.call("dispatch.get", challanId=ids[number])["photos"]:
                owner.call("dispatch.removePhoto", challanId=ids[number], photoId=ph["id"])
            challans[number] |= {"state": "waiting", "packed": {}}
        elif action == "mark" and (number := pick(["waiting"])):
            owner.call("dispatch.markSent", challanIds=[ids[number]])
            challans[number]["state"] = "register"
        elif action == "remove" and (number := pick(["waiting", "register"])):
            owner.call("challans.remove", id=ids[number])
            challans.pop(number)
        if step % 6 == 0:
            assert {k: v for k, v in on_hand(owner).items() if v} == model(), (seed, step, action)
    assert {k: v for k, v in on_hand(owner).items() if v} == model()
    check = owner.call("stock.check")
    assert check["ok"], check["problems"]
    from backend.services.upgrade import rebuild_stock

    rebuild_stock(server.db, server.db.users.find_one({"email": owner.email})["teamId"])
    assert {k: v for k, v in on_hand(owner).items() if v} == model()


def test_times_are_indian_days(server):
    """At 1 am in India the server's own clock still says yesterday."""
    from datetime import datetime, timezone

    from backend.core import indian_day

    assert indian_day(datetime(2026, 12, 21, 19, 30, tzinfo=timezone.utc)) == "2026-12-22"
    assert indian_day(datetime(2026, 12, 21, 18, 29, tzinfo=timezone.utc)) == "2026-12-21"
    assert indian_day(datetime(2026, 12, 21, 18, 30)) == "2026-12-22"
    assert now() - now() < timedelta(seconds=1)
