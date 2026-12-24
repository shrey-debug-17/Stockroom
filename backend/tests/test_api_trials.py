"""Trials, returns (RTS) and bill done: what each does to stock, and what waits for a person to say."""

import pytest

from .conftest import Person, Refused, confirmed_invoice, dispatch, receive, today
from .tally import tally_bill

CODE = "B2PB-B1D"


def on_hand(p) -> dict[str, float]:
    return {r["code"] or r["name"]: r["onHand"] for r in p.call("stock.list")["products"]}


def sheet(p: Person, *rows: str) -> dict:
    """Uploads the register: "T-1,10,FOR TRIAL" or "T-1,10,FOR TRIAL,CODE,COMPANY,DATE" for each row."""
    full = []
    for row in rows:
        number, qty, status, *rest = row.split(",")
        code, company, day = [*rest, *[None] * 3][:3]
        full.append(f"{day or today()},{number},{company or 'ACME CONTROLS'},{code or CODE},,{qty},{status},RAVI")
    response = p.register(full)
    assert response.status_code == 200, response.text
    return response.json()


def find(p: Person, number: str) -> dict:
    return p.call("challans.get", id=next(c["id"] for c in p.call("challans.list")["challans"] if c["number"] == number))


def bill(p: Person, items: list[tuple], trial: str | None = None, **more) -> dict:
    """Uploads a made-up bill and opens it."""
    response = p.send("POST", f"/api/bills{f'?trial={trial}' if trial else ''}", content=tally_bill(items, **more), headers={"x-file-name": "bill.pdf"})
    if response.status_code not in (200, 201):
        raise Refused(response.status_code, response.json()["message"])
    return p.call("bills.get", id=response.json()["id"], challanId=trial)


def close(p: Person, b: dict, **qty) -> None:
    items = [{"key": r["key"], "line": r["line"], "qty": qty.get("qty", r["qty"])} for r in b["trial"]["rows"] if r["line"]]
    p.call("bills.closeTrial", id=b["id"], version=b["version"], challanId=b["trial"]["id"], items=items)


@pytest.fixture
def team(server):
    owner, member = server.team()
    receive(owner, confirmed_invoice(owner, "IN-1", [{"productCode": CODE, "description": "PUSH BUTTON", "orderedQty": 500}]), total=20, unitsPerBox=20)
    return owner, member


def test_ten_out_four_back_six_billed(team):
    """The whole life of a trial. Stock moves when the goods do, and only then."""
    owner, member = team
    sheet(owner, "T-1,10,FOR TRIAL")
    c = find(owner, "T-1")
    assert (c["kind"], c["ask"], c["dispatch"], c["trial"]["state"]) == ("trial", False, "waiting", "to-pack")
    assert on_hand(owner) == {CODE: 20}
    with pytest.raises(Refused, match="haven't left the store yet"):
        member.call("challans.recordReturn", id=c["id"], items=[{"key": c["lines"][0]["key"], "qty": 1}], note="")

    dispatch(member, c["id"])
    assert on_hand(owner) == {CODE: 10}
    row = owner.call("stock.list")["products"][0]
    assert (row["onHand"], row["onTrial"]) == (10, 10)
    c = find(owner, "T-1")
    assert (c["trial"]["state"], c["trial"]["out"], c["lines"][0]["stock"]) == ("out", 10, "on-trial")

    # Four come back. They are in stock again, the rest stays out.
    key = c["lines"][0]["key"]
    with pytest.raises(Refused, match="Only 10 of B2PB-B1D are still out"):
        member.call("challans.recordReturn", id=c["id"], items=[{"key": key, "qty": 11}], note="")
    member.call("challans.recordReturn", id=c["id"], items=[{"key": key, "qty": 4}], note="one box open")
    assert on_hand(owner) == {CODE: 14}
    c = find(owner, "T-1")
    assert (c["trial"]["state"], c["trial"]["out"], c["trial"]["back"]) == ("part-returned", 6, 4)

    # The register says billed: nothing leaves stock, the bill is asked for.
    sheet(owner, "T-1,10,BILL DONE")
    assert on_hand(owner) == {CODE: 14}
    c = find(owner, "T-1")
    assert (c["kind"], c["trial"]["state"], c["trial"]["toBill"]) == ("bill", "bill", 6)
    trials = owner.call("challans.trials", show="bill", search="")
    assert [t["number"] for t in trials["trials"]] == ["T-1"] and trials["counts"]["bill"] == 1 and (trials["out"], trials["toBill"]) == (0, 6)

    # The bill closes it. Still no stock moves: the goods left when the trial went out.
    b = bill(member, [(CODE, "Push button", 6)], c["id"])
    assert (b["kind"], b["status"], b["number"], b["customer"]) == ("trial", "ready", "EX/26-27/0123", "ACME CONTROLS")
    assert [(r["model"], r["out"], r["qty"], r["sure"]) for r in b["trial"]["rows"]] == [(CODE, 6, 6, True)] and b["trial"]["sameCustomer"]
    close(member, b)
    assert on_hand(owner) == {CODE: 14}
    c = find(owner, "T-1")
    assert {k: c["trial"][k] for k in ("state", "sent", "back", "sold", "out", "toBill")} == {"state": "sold", "sent": 10, "back": 4, "sold": 6, "out": 0, "toBill": 0}
    assert [e["what"] for e in c["history"]] == ["sold", "returned", "dispatched", "added"]
    assert owner.call("bills.get", id=b["id"])["state"] == "done"

    # The same again changes nothing: the register, the bill, a second tap on the old page.
    assert sheet(owner, "T-1,10,BILL DONE")["unchanged"] == 1
    assert bill(owner, [(CODE, "Push button", 6)], c["id"])["id"] == b["id"]
    with pytest.raises(Refused, match="Someone else changed this bill"):
        close(member, b)
    assert on_hand(owner) == {CODE: 14} and owner.call("stock.check")["ok"]
    kinds = [(m["kind"], m["qty"]) for m in owner.call("stock.product", key=row["key"])["moves"]]
    assert kinds == [("trial_back", 4), ("trial_out", -10), ("received", 20)]

    # The owner can take both back.
    with pytest.raises(Refused, match="Only the team owner"):
        member.call("challans.undoSale", id=c["id"], saleId=c["history"][0]["id"])
    with pytest.raises(Refused, match="A bill was closed against these goods"):
        owner.call("dispatch.undo", challanId=c["id"])
    owner.call("challans.undoSale", id=c["id"], saleId=c["history"][0]["id"])
    assert find(owner, "T-1")["trial"]["state"] == "bill" and owner.call("bills.get", id=b["id"])["state"] == "ready"
    with pytest.raises(Refused, match="already came back"):
        owner.call("dispatch.undo", challanId=c["id"])
    owner.call("challans.undoReturn", id=c["id"], returnId=c["history"][1]["id"])
    assert on_hand(owner) == {CODE: 10} and find(owner, "T-1")["trial"]["out"] == 10
    owner.call("dispatch.undo", challanId=c["id"])
    assert on_hand(owner) == {CODE: 20} and owner.call("stock.check")["ok"]


def test_the_register_says_it_came_back(team):
    owner, _ = team
    sheet(owner, "T-1,10,FOR TRIAL")
    dispatch(owner, find(owner, "T-1")["id"])
    member_return = {"key": find(owner, "T-1")["lines"][0]["key"], "qty": 3}
    owner.call("challans.recordReturn", id=find(owner, "T-1")["id"], items=[member_return], note="")
    assert on_hand(owner) == {CODE: 13}
    # Finance marks the whole challan RTS: only the seven not counted in yet come back now.
    sheet(owner, "T-1,10,MATERIAL RETURN (RTS)")
    assert on_hand(owner) == {CODE: 20}
    c = find(owner, "T-1")
    assert (c["kind"], c["trial"]["state"], c["trial"]["back"], c["trial"]["out"]) == ("rts", "returned", 10, 0)
    assert [(e["what"], e["items"][0]["qty"]) for e in c["history"][:2]] == [("returned-register", 7), ("returned", 3)]
    # Corrected in the sheet: it's out again.
    sheet(owner, "T-1,10,FOR TRIAL")
    assert on_hand(owner) == {CODE: 13} and find(owner, "T-1")["trial"]["out"] == 7
    assert owner.call("stock.check")["ok"]


def test_rows_of_one_challan_with_different_remarks(team):
    owner, _ = team
    sheet(owner, "T-1,10,FOR TRIAL")
    dispatch(owner, find(owner, "T-1")["id"])
    sheet(owner, "T-1,4,RTS", "T-1,6,BILL DONE")
    c = find(owner, "T-1")
    assert (c["kind"], c["trial"]["state"]) == ("mixed", "bill")
    assert (c["trial"]["back"], c["trial"]["out"], c["trial"]["toBill"]) == (4, 6, 6)
    assert [(r["remark"], r["qty"]) for r in c["lines"][0]["remarks"]] == [("RTS", 4), ("BILL DONE", 6)]
    assert on_hand(owner) == {CODE: 14}


def test_a_challan_first_seen_when_it_is_over(team):
    """Never packed here. Billed: its goods are taken out once. Returned: they went and came back."""
    owner, _ = team
    result = sheet(owner, "B-1,3,BILL DONE (5-6-26)", "R-1,2,RTS", "T-1,1,FOR TRIAL")
    assert result["sorted"] == {"trial": 1, "rts": 1, "bill": 1, "other": 0, "mixed": 0, "ask": 0} and result["toChoose"] == 0
    assert on_hand(owner) == {CODE: 17}
    b, r = find(owner, "B-1"), find(owner, "R-1")
    assert (b["dispatch"], b["trial"]["state"], b["lines"][0]["took"]) == ("register", "bill", 3)
    assert (r["dispatch"], r["trial"]["state"], r["lines"][0]["took"], r["lines"][0]["put"]) == ("register", "returned", 2, 2)
    with pytest.raises(Refused, match="nothing to pack"):
        dispatch(owner, b["id"])
    # Nobody will look for a bill that old: the owner closes it.
    owner.call("challans.closeWithoutBill", ids=[b["id"]])
    assert find(owner, "B-1")["trial"]["state"] == "sold" and on_hand(owner) == {CODE: 17}
    assert owner.call("challans.trials", show="sold", search="")["trials"][0]["closedWithout"]
    # Goods sent before Stockroom had any of them came from stock it never counted.
    sheet(owner, "OLD-1,5,BILL DONE,,,01-01-2025")
    assert find(owner, "OLD-1")["lines"][0]["stock"] == "before-stock" and on_hand(owner) == {CODE: 17}


# --------------------------------------------------------------- not plain


def test_an_unclear_remark_waits_for_a_person(team):
    owner, member = team
    result = sheet(owner, "U-1,2,BOM DONE (USE IN PANEL)", "U-2,3,", "U-3,1,BOM DONE (USE IN PANEL)", "T-1,1,FOR TRIAL")
    assert result["toChoose"] == 3 and result["sorted"]["ask"] == 3 and result["sorted"]["trial"] == 1
    c = find(owner, "U-1")
    assert (c["kind"], c["ask"], c["dispatch"], c["lines"][0]["stock"], c["trial"]["state"]) == ("", True, "none", "choose", "")
    with pytest.raises(Refused, match="Nobody has said yet what this challan is"):
        dispatch(owner, c["id"])
    assert on_hand(owner) == {CODE: 20}

    waiting = member.call("challans.toChoose")
    assert waiting["challans"] == 3
    used, empty = sorted(waiting["groups"], key=lambda g: -len(g["challans"]))
    assert ([c["number"] for c in used["challans"]], used["hint"], used["goods"]) == (["U-1", "U-3"], "other", "left")
    assert ([c["number"] for c in empty["challans"]], empty["remark"], empty["hint"]) == (["U-2"], "", "")

    ids = [c["id"] for c in used["challans"]]
    with pytest.raises(Refused, match="Say what happens to the goods"):
        member.call("challans.choose", ids=ids, remark=used["remark"], kind="other", note="Used in our panel")
    assert member.call("challans.choose", ids=ids, remark=used["remark"], kind="other", goods="left", note="Used in our panel") == 2
    assert on_hand(owner) == {CODE: 17}
    c = find(owner, "U-1")
    assert (c["kind"], c["ask"], c["kinds"][0]["note"], c["kinds"][0]["how"], c["trial"]["state"]) == ("other", False, "Used in our panel", "chosen", "")
    member.call("challans.choose", ids=[empty["challans"][0]["id"]], remark="", kind="trial", note="")
    assert find(owner, "U-2")["trial"]["state"] == "to-pack"
    assert member.call("challans.toChoose") == {"groups": [], "challans": 0}

    # The choice holds however often the register comes again, and a new challan with the same remark is offered it.
    sheet(owner, "U-1,2,BOM DONE (USE IN PANEL)", "U-2,3,", "U-4,1,BOM DONE (USE IN PANEL)")
    assert find(owner, "U-1")["kind"] == "other" and on_hand(owner) == {CODE: 17}
    again = member.call("challans.toChoose")["groups"][0]
    assert (again["hint"], again["goods"], again["note"]) == ("other", "left", "Used in our panel")

    # What is settled is the owner's to change, and stock follows.
    with pytest.raises(Refused, match="already sorted"):
        member.call("challans.choose", ids=[c["id"]], remark=used["remark"], kind="other", goods="stay", note="Not used after all")
    owner.call("challans.choose", ids=[c["id"]], remark=used["remark"], kind="other", goods="stay", note="Not used after all")
    assert on_hand(owner) == {CODE: 19} and find(owner, "U-1")["lines"][0]["stock"] == "stays"
    owner.call("challans.choose", ids=[c["id"]], remark=used["remark"], kind="other", goods="pack", note="Goes to the customer")
    assert find(owner, "U-1")["dispatch"] == "waiting"
    dispatch(owner, c["id"])
    assert on_hand(owner) == {CODE: 17} and find(owner, "U-1")["lines"][0]["stock"] == "out"
    assert owner.call("stock.check")["ok"]


def test_a_new_remark_on_goods_already_out_changes_nothing_until_it_is_clear(team):
    owner, member = team
    sheet(owner, "T-1,10,FOR TRIAL")
    dispatch(owner, find(owner, "T-1")["id"])
    sheet(owner, "T-1,10,BILL PENDING")
    c = find(owner, "T-1")
    assert (c["ask"], c["kind"], c["trial"]["state"], c["trial"]["out"]) == (True, "trial", "out", 10) and on_hand(owner) == {CODE: 10}
    group = member.call("challans.toChoose")["groups"][0]
    assert group["remark"] == "BILL PENDING"
    member.call("challans.choose", ids=[c["id"]], remark=group["remark"], kind="trial", note="")
    assert not find(owner, "T-1")["ask"]
    # The remark is wiped in the sheet: the goods are still what they were.
    sheet(owner, "T-1,10,")
    assert (find(owner, "T-1")["ask"], find(owner, "T-1")["trial"]["out"]) == (False, 10) and on_hand(owner) == {CODE: 10}


def test_a_return_with_a_number_of_its_own(team):
    """The return comes in as another challan. It closes the trial it belongs to, and counts once."""
    owner, member = team
    sheet(owner, "T-1,10,FOR TRIAL")
    dispatch(owner, find(owner, "T-1")["id"])
    # It names the trial: nothing to ask.
    sheet(owner, "T-1,10,FOR TRIAL", "R-1,4,RTS AGAINST CH NO T-1")
    r, t = find(owner, "R-1"), find(owner, "T-1")
    assert r["returnOf"] == {"id": t["id"], "number": "T-1"} and r["dispatch"] == "none" and r["lines"][0]["stock"] == "return-of"
    assert (t["trial"]["back"], t["trial"]["out"]) == (4, 6) and on_hand(owner) == {CODE: 14}
    assert sheet(owner, "T-1,10,FOR TRIAL", "R-1,4,RTS AGAINST CH NO T-1")["unchanged"] == 2
    # Corrected to five, then more than is out: never more than went.
    sheet(owner, "R-1,5,RTS AGAINST CH NO T-1")
    assert on_hand(owner) == {CODE: 15}
    problems = sheet(owner, "R-1,12,RTS AGAINST CH NO T-1")["problems"]
    assert any("2 more than was out on challan T-1" in p for p in problems) and on_hand(owner) == {CODE: 20}
    with pytest.raises(Refused, match="Undo the dispatch first"):
        owner.call("challans.remove", id=find(owner, "T-1")["id"])
    with pytest.raises(Refused, match="already came back"):
        owner.call("dispatch.undo", challanId=find(owner, "T-1")["id"])
    owner.call("challans.remove", id=r["id"])
    assert on_hand(owner) == {CODE: 10} and find(owner, "T-1")["trial"]["out"] == 10

    # It names none, and something of theirs is out: a person says whose it is.
    result = sheet(owner, "R-2,3,RTS")
    assert result["toChoose"] == 1 and on_hand(owner) == {CODE: 10}
    group = member.call("challans.toChoose")["groups"][0]
    assert group["which"] and [m["number"] for m in group["challans"][0]["matches"]] == ["T-1"] and group["challans"][0]["matches"][0]["goods"] == ["10 × B2PB-B1D"]
    member.call("challans.choose", ids=[group["challans"][0]["id"]], remark="RTS", kind="rts", note="", of=group["challans"][0]["matches"][0]["id"])
    assert on_hand(owner) == {CODE: 13} and find(owner, "T-1")["trial"]["back"] == 3
    assert owner.call("stock.check")["ok"]
    # Nothing of another customer's is out, so theirs went and came back by itself.
    sheet(owner, "R-3,2,RTS,,SOMEBODY ELSE")
    assert not find(owner, "R-3")["ask"] and on_hand(owner) == {CODE: 13}


def test_a_return_and_its_trial_in_the_same_sheet(team):
    owner, _ = team
    sheet(owner, "R-1,1,RTS AGAINST CH NO T-9", "T-9,4,FOR TRIAL")
    assert find(owner, "R-1")["returnOf"]["number"] == "T-9"
    t = find(owner, "T-9")
    assert (t["dispatch"], t["trial"]["out"], t["trial"]["back"]) == ("register", 3, 1) and on_hand(owner) == {CODE: 17}


def test_marked_as_already_sent(team):
    owner, _ = team
    sheet(owner, "T-1,4,FOR TRIAL")
    owner.call("dispatch.markSent", challanIds=[find(owner, "T-1")["id"]])
    assert on_hand(owner) == {CODE: 16} and find(owner, "T-1")["trial"]["out"] == 4
    sheet(owner, "T-1,4,BILL DONE")
    with pytest.raises(Refused, match="The register says these goods have left"):
        owner.call("dispatch.undo", challanId=find(owner, "T-1")["id"])
    sheet(owner, "T-1,4,FOR TRIAL")
    owner.call("dispatch.undo", challanId=find(owner, "T-1")["id"])
    assert on_hand(owner) == {CODE: 20} and owner.call("stock.check")["ok"]


def test_the_trials_page(team):
    owner, _ = team
    sheet(owner, "T-1,4,FOR TRIAL", "T-2,2,WILL GET BACK,,BETA PANELS", "T-3,1,FOR TRIAL,,GAMMA", "B-1,1,BILL DONE,,DELTA", "R-1,1,RTS,,OMEGA", "O-1,1,CHECK THIS")
    for number in ("T-1", "T-2"):
        dispatch(owner, find(owner, number)["id"])
    page = owner.call("challans.trials", show="open", search="")
    assert page["counts"] == {"open": 3, "toPack": 1, "bill": 1, "returned": 1, "sold": 0, "all": 5}
    assert (page["out"], page["toBill"], page["customers"], page["toChoose"]) == (6, 1, 3, 1)
    assert owner.call("challans.waiting") == {"sort": 1, "bills": 1}  # the number in the menu
    assert sorted(t["number"] for t in page["trials"]) == ["B-1", "T-1", "T-2"]
    t = next(t for t in page["trials"] if t["number"] == "T-1")
    assert (t["daysOut"], t["dispatch"], t["lines"][0]["name"], t["lines"][0]["out"]) == (0, "dispatched", "PUSH BUTTON", 4)
    for show, numbers in {"to-pack": ["T-3"], "bill": ["B-1"], "returned": ["R-1"], "sold": [], "all": ["B-1", "R-1", "T-1", "T-2", "T-3"]}.items():
        assert sorted(t["number"] for t in owner.call("challans.trials", show=show, search="")["trials"]) == numbers, show
    for term, numbers in {"beta": ["T-2"], "b2pb-b1d": ["B-1", "R-1", "T-1", "T-2", "T-3"], "T-1": ["T-1"], "nothing like it": []}.items():
        assert sorted(t["number"] for t in owner.call("challans.trials", show="all", search=term)["trials"]) == numbers, term


def test_trial_work_at_the_same_moment(team, together):
    owner, member = team
    sheet(owner, "T-1,10,FOR TRIAL")
    c = find(owner, "T-1")
    dispatch(owner, c["id"])
    key = c["lines"][0]["key"]
    # Six people each take back three of ten: three get through.
    results = together(*[lambda who=who: who.call("challans.recordReturn", id=c["id"], items=[{"key": key, "qty": 3}], note="") for who in (owner, member) * 3])
    assert sum(r is None for r in results) == 3 and on_hand(owner) == {CODE: 19}
    # The register says it all came back while somebody bills the last one.
    b = bill(owner, [(CODE, "", 1)], c["id"])
    together(lambda: sheet(owner, "T-1,10,RTS"), lambda: close(member, b))
    t = find(owner, "T-1")["trial"]
    assert t["back"] + t["sold"] == 10 and t["out"] == 0 and on_hand(owner) == {CODE: 10 + t["back"]}
    assert owner.call("stock.check")["ok"]
