"""The company's own bills: read from PDF, closing a trial, or dispatched on their own after the goods are photographed."""

import pytest

from .conftest import Refused, confirmed_invoice, dispatch, png, receive
from .tally import A, tally_bill
from .test_api_trials import bill, close, find, on_hand, sheet

E5, RELAY, SUPPLY = (row[0] for row in A)


@pytest.fixture
def team(server):
    owner, member = server.team()
    invoice = confirmed_invoice(owner, "IN-1", [{"productCode": code, "description": what.upper(), "orderedQty": 500} for code, what, _ in A], supplier="Maker India Pvt. Ltd.")
    for line, (qty, per) in enumerate([(20, 1), (200, 10), (20, 1)]):
        receive(owner, invoice, line, total=qty, unitsPerBox=per, boxes=qty // per, perBoxSource="entered")
    return owner, member


def photo(p, b: dict, labels: list[str], codes: list[str] = [], text: str = "", boxes: int = 0, seed: int = 1) -> str:
    """Adds a photo of the goods, with what the phone would read on each label in it."""
    id = p.call("bills.addPhoto", id=b["id"], fileId=p.upload(png(seed)))
    seen = {"count": boxes, "by": "labels", "spots": [], "turns": 0} if boxes > 1 else None
    p.call("bills.readPhoto", id=b["id"], photoId=id, text=text or "\n".join(labels), labels=[{"text": l, "codes": []} for l in labels], codes=codes, boxesSeen=seen)
    return id


def opened(p, b: dict) -> dict:
    return p.call("bills.get", id=b["id"], challanId=None)


def send(p, b: dict, part: bool = False) -> None:
    now = opened(p, b)
    p.call("bills.confirm", id=b["id"], items=[{"line": l["id"], "qty": l["found"]} for l in now["lines"] if l["found"]], part=part)


def test_a_bill_goes_out_after_its_goods_are_photographed(team):
    owner, member = team
    b = bill(member, A)
    assert (b["kind"], b["status"], b["state"], b["number"], b["date"], b["customer"]) == ("direct", "ready", "ready", "EX/26-27/0123", "2026-12-24", "ACME CONTROLS")
    assert [(l["code"], l["qty"], l["product"]["onHand"], l["state"]) for l in b["lines"]] == [(E5, 5, 20, "missing"), (RELAY, 70, 200, "missing"), (SUPPLY, 5, 20, "missing")]
    assert b["problems"] == ["Photograph the goods going out."] and b["ready"] == ""
    with pytest.raises(Refused, match="Photograph the goods"):
        member.call("bills.confirm", id=b["id"], items=[{"line": b["lines"][0]["id"], "qty": 5}], part=True)

    # Two products on one photo, each label by itself. The relays' box has 10 in it, as received.
    photo(member, b, ["OMRON\nE5CC-QX2ASM-800\nTEMPERATURE CONTROLLER"] * 5 + ["omron MY2N-GS-R DC24 RELAY"] * 6)
    now = opened(member, b)
    assert [(l["found"], l["state"]) for l in now["lines"]] == [(5, "matched"), (60, "short"), (0, "missing")] and now["ready"] == "part"
    assert [(i["name"], i["boxes"], i["perBox"], i["perBoxFrom"]) for i in now["photos"][0]["items"]] == [(E5, 5, 1, "assumed"), (RELAY, 6, 10, "known")]
    with pytest.raises(Refused, match="only a part of the bill"):
        send(member, b)
    photo(member, b, ["MODEL: MY2N-GS-R DC24\nQTY: 10 PCS"], seed=2)
    third = photo(member, b, ["S8VK-C12024"] * 2, seed=3, boxes=5)
    now = opened(member, b)
    assert [l["state"] for l in now["lines"]] == ["matched", "matched", "matched"] and now["ready"] == "all"  # one product: the boxes seen count
    # One too many is refused until it's put right.
    member.call("bills.setPhoto", id=b["id"], photoId=third, items=[{"line": now["lines"][2]["id"], "qty": 6}])
    now = opened(member, b)
    assert now["lines"][2]["state"] == "over" and now["problems"] == ["S8VK-C12024: 6 on the photos, and the bill says 5. Take 1 out."]
    with pytest.raises(Refused, match="Take 1 out"):
        send(member, b)
    member.call("bills.setPhoto", id=b["id"], photoId=third, items=[{"line": now["lines"][2]["id"], "qty": 5}])
    assert on_hand(owner) == {E5: 20, RELAY: 200, SUPPLY: 20}

    send(member, b)
    assert on_hand(owner) == {E5: 15, RELAY: 130, SUPPLY: 15}
    done = opened(owner, b)
    assert (done["state"], done["locked"], len(done["sent"]), done["photos"]) == ("done", True, 1, [])
    with pytest.raises(Refused, match="Everything on this bill has been dispatched"):
        photo(member, b, [E5])
    product = owner.call("stock.product", key=done["lines"][0]["product"]["key"])
    assert (product["moves"][0]["kind"], product["moves"][0]["qty"], product["moves"][0]["bill"], product["moves"][0]["party"]) == ("bill_out", -5, {"id": b["id"], "number": "EX/26-27/0123"}, "ACME CONTROLS")
    slip = owner.send("GET", f"/api/bills/{b['id']}/slip/{done['sent'][0]['id']}.pdf")
    assert slip.status_code == 200 and slip.content[:4] == b"%PDF"
    assert member.send("GET", f"/api/bills/{b['id']}/slip/{b['id']}.pdf").status_code == 404

    # The same bill again, the very file or a fresh print of it, is the one already here.
    assert bill(owner, A)["id"] == b["id"]
    assert bill(owner, A, copies=3)["id"] == b["id"]
    # The owner takes it back: the goods are in stock, the photos open to correct.
    with pytest.raises(Refused, match="Only the team owner"):
        member.call("bills.undo", id=b["id"], dispatchId=done["sent"][0]["id"])
    owner.call("bills.undo", id=b["id"], dispatchId=done["sent"][0]["id"])
    with pytest.raises(Refused, match="already undone"):
        owner.call("bills.undo", id=b["id"], dispatchId=done["sent"][0]["id"])
    assert on_hand(owner) == {E5: 20, RELAY: 200, SUPPLY: 20}
    again = opened(owner, b)
    assert again["ready"] == "all" and len(again["photos"]) == 3 and again["sent"][0]["undone"]
    send(member, b)
    assert on_hand(owner) == {E5: 15, RELAY: 130, SUPPLY: 15} and owner.call("stock.check")["ok"]


def test_a_bill_sent_in_parts(team):
    owner, member = team
    b = bill(member, A)
    photo(member, b, [E5] * 3)
    send(member, b, part=True)
    now = opened(member, b)
    assert now["state"] == "part" and [(l["sent"], l["left"]) for l in now["lines"]] == [(3, 2), (0, 70), (0, 5)]
    assert owner.call("bills.list", search="")["bills"][0] | {"added": 0, "last": 0} == {
        "id": b["id"], "number": "EX/26-27/0123", "date": "2026-12-24", "customer": "ACME CONTROLS", "state": "part", "packing": False, "products": 3, "units": 80, "left": 77, "names": [E5, RELAY, SUPPLY], "added": 0, "last": 0,
    }
    photo(member, b, [E5] * 3, seed=5)
    assert "only 2 left to send" in opened(member, b)["problems"][0]
    member.call("bills.removePhoto", id=b["id"], photoId=opened(member, b)["photos"][0]["id"])
    photo(member, b, [E5] * 2 + [SUPPLY] * 5 + ["MY2N-GS-R DC24 QTY 10"] * 7, seed=6)
    send(member, b)
    assert opened(owner, b)["state"] == "done" and on_hand(owner) == {E5: 15, RELAY: 130, SUPPLY: 15}
    assert owner.call("stock.check")["ok"]


def test_what_is_not_on_the_bill_is_never_counted(team):
    owner, member = team
    b = bill(member, A[:1])
    # Another product that is in stock, and a sibling one character away, which is a different product.
    p = photo(member, b, [E5, E5, "S8VK-C12024 24VDC", "OMRON E5CC-QX2ASM-802"])
    now = opened(member, b)
    line = now["lines"][0]["id"]
    assert now["lines"][0]["found"] == 2 and now["photos"][0]["unknown"] == [{"read": SUPPLY, "boxes": 1, "qty": 1, "like": None}, {"read": "E5CC-QX2ASM-802", "boxes": 1, "qty": 1, "like": line}]
    assert now["problems"] == ["Photo 1 shows S8VK-C12024, which isn't on this bill. Take it out.", "Photo 1 has a label that reads E5CC-QX2ASM-802. The bill has E5CC-QX2ASM-800. Say whether it's that."]
    with pytest.raises(Refused, match="isn't on this bill"):
        send(member, b, part=True)
    member.call("bills.settleLabel", id=b["id"], photoId=p, read=SUPPLY, line=None)
    member.call("bills.settleLabel", id=b["id"], photoId=p, read="E5CC-QX2ASM-802", line=line)  # misread: it does say 800
    with pytest.raises(Refused, match="already dealt with"):
        member.call("bills.settleLabel", id=b["id"], photoId=p, read=SUPPLY, line=None)
    assert opened(member, b)["lines"][0]["found"] == 3 and opened(member, b)["ready"] == "part"
    member.call("bills.setPhoto", id=b["id"], photoId=p, items=[{"line": line, "qty": 5}])
    assert opened(member, b)["ready"] == "all"
    with pytest.raises(Refused, match="isn't on this bill"):
        member.call("bills.setPhoto", id=b["id"], photoId=p, items=[{"line": b["id"], "qty": 5}])
    # A photo nothing could be read on has to be filled in by hand, and a late reading never undoes that.
    q = photo(member, b, [], text="FRAGILE\nTHIS SIDE UP", seed=9)
    assert "No product was recognised on photo 2" in opened(member, b)["problems"][0]
    member.call("bills.setPhoto", id=b["id"], photoId=q, items=[])
    member.call("bills.readPhoto", id=b["id"], photoId=q, text=E5, labels=[{"text": E5, "codes": []}], codes=[])
    now = opened(member, b)
    assert now["photos"][1]["items"] == [] and now["ready"] == "all"
    send(member, b)
    assert on_hand(owner)[E5] == 15


def test_a_bill_nobody_can_be_sure_of_is_checked_first(team):
    owner, member = team
    b = bill(member, A[:2], total=False)
    assert b["status"] == "check"
    with pytest.raises(Refused, match="Check what was read"):
        photo(member, b, [E5])
    form = {"id": b["id"], "version": b["version"], "number": b["number"], "date": b["date"], "customer": b["customer"]}
    lines = [{"id": l["id"], "code": l["code"], "description": l["description"], "qty": l["qty"], "productKey": None, "chosen": False} for l in b["lines"]]
    for change, message in [({"number": ""}, "the bill's number"), ({"date": None}, "its date"), ({"lines": []}, "at least one product"), ({"lines": [{**lines[0], "qty": 0}]}, "above zero"), ({"lines": [{**lines[0], "code": "", "description": ""}]}, "needs a product")]:
        with pytest.raises(Refused, match=message):
            member.call("bills.save", **{**form, "lines": lines, **change})
    member.call("bills.save", **form, lines=[*lines, {**lines[0], "id": None, "qty": 2}])
    b = opened(member, b)
    assert b["status"] == "ready" and [(l["code"], l["qty"]) for l in b["lines"]] == [(E5, 7), (RELAY, 70)]  # the same product twice is one line
    with pytest.raises(Refused, match="Someone else changed this bill"):
        member.call("bills.save", **form, lines=lines)
    # Another bill can't take its number in the same financial year; next year's can.
    other = bill(member, A[2:], total=False, number="X-1")
    form = {"id": other["id"], "version": 1, "number": "ex/26-27/0123", "date": "2027-03-31", "customer": "", "lines": [{**lines[0], "id": None}]}
    with pytest.raises(Refused, match="is already here"):
        member.call("bills.save", **form)
    member.call("bills.save", **{**form, "date": "2027-04-01"})
    # A bill with the number of another and other goods on it isn't taken for that one.
    third = bill(member, A[2:])
    assert third["id"] != b["id"] and third["status"] == "check"
    member.call("bills.discard", id=third["id"])
    with pytest.raises(Refused, match="isn't in Stockroom"):
        opened(member, third)


def test_only_a_pdf_and_only_ours(team, server):
    owner, member = team
    for data in (b"", b"hello", png(3), b"PK\x03\x04", b"%PDF-1.4 broken"):
        assert member.send("POST", "/api/bills", content=data, headers={"x-file-name": "b.pdf"}).status_code == 400
    # A supplier's invoice, whose goods have just come in, isn't something to send out.
    b = bill(member, A, seller="MAKER INDIA PVT. LTD.", number="S-1")
    assert b["notOurs"] == "MAKER INDIA PVT. LTD."
    assert bill(member, A, number="S-2")["notOurs"] == ""
    stranger = server.join()
    with pytest.raises(Refused, match="isn't in Stockroom"):
        opened(stranger, b)
    assert bill(stranger, A, seller="MAKER INDIA PVT. LTD.", number="S-1")["id"] != b["id"]


def test_a_scanned_bill_is_read_by_the_phone(team):
    from pypdf import PdfWriter
    import io

    owner, member = team
    out = io.BytesIO()
    w = PdfWriter()
    w.add_blank_page(595, 842)
    w.write(out)
    response = member.send("POST", "/api/bills", content=out.getvalue(), headers={"x-file-name": "scan.pdf"})
    b = opened(member, response.json())
    assert b["status"] == "unread" and b["lines"] == []
    text = "TAX INVOICE\nEXAMPLE AUTOMATION\nInvoice No.: SC-9          Dated: 24-Dec-26\nBuyer (Bill to)\nACME CONTROLS\nSl  Description of Goods        HSN/SAC    Quantity    Rate    Amount\n1   E5CC-QX2ASM-800             90321090   5 Nos       100.00   500.00\nTotal                                      5 Nos"
    member.call("bills.applyReading", id=b["id"], text={"full": text, "header": text})
    b = opened(member, b)
    assert (b["status"], b["number"], b["date"]) == ("check", "SC-9", "2026-12-24") and [(l["code"], l["qty"]) for l in b["lines"]] == [(E5, 5)]


# ------------------------------------------------------------- with trials


def test_goods_on_trial_are_not_sent_a_second_time(team):
    """The customer keeps goods they had on trial, and the bill is uploaded on the Bills page by mistake."""
    owner, member = team
    sheet(owner, f"T-1,5,FOR TRIAL,{E5}")
    dispatch(owner, find(owner, "T-1")["id"])
    assert on_hand(owner)[E5] == 15
    b = bill(member, A, buyer="Acme Controls Pvt. Ltd.")
    assert [(m["number"], m["goods"]) for m in b["maybeOnTrial"]] == [("T-1", ["5 × E5CC-QX2ASM-800"])]
    member.call("bills.useForTrial", id=b["id"], challanId=find(owner, "T-1")["id"])
    b = opened(member, b)
    assert b["kind"] == "trial" and [(r["model"], r["qty"]) for r in b["trial"]["rows"]] == [(E5, 5)]
    with pytest.raises(Refused, match="closes a trial"):
        photo(member, b, [E5])
    close(member, b)
    assert on_hand(owner)[E5] == 15 and find(owner, "T-1")["trial"]["state"] == "sold"

    # The rest of the bill wasn't on trial: it leaves the store now, and the five can't go again.
    b = opened(member, b)
    assert b["state"] == "part" and [(l["used"], l["left"]) for l in b["lines"]] == [(5, 0), (0, 70), (0, 5)]
    member.call("bills.dispatchRest", id=b["id"])
    photo(member, b, [E5] + ["MY2N-GS-R DC24 QTY 10"] * 7 + [SUPPLY] * 5)
    assert "only 0 left to send" in opened(member, b)["problems"][0]
    id = opened(member, b)["photos"][0]["id"]
    member.call("bills.setPhoto", id=b["id"], photoId=id, items=[{"line": l["id"], "qty": l["left"]} for l in opened(member, b)["lines"]])
    send(member, b)
    assert on_hand(owner) == {E5: 15, RELAY: 130, SUPPLY: 15}
    assert opened(owner, b)["state"] == "done" and owner.call("stock.check")["ok"]
    with pytest.raises(Refused, match="already dispatched on its own"):
        sheet(owner, f"T-2,5,FOR TRIAL,{E5}")
        dispatch(owner, find(owner, "T-2")["id"])
        bill(member, A, find(owner, "T-2")["id"], buyer="Acme Controls Pvt. Ltd.")


def test_one_bill_for_two_trials_and_two_bills_for_one(team):
    owner, member = team
    sheet(owner, f"T-1,3,BILL DONE,{E5}", f"T-2,4,BILL DONE,{E5}")
    one, two = find(owner, "T-1")["id"], find(owner, "T-2")["id"]
    b = bill(member, [(E5, "", 5)], one)
    close(member, b)
    b = bill(member, [(E5, "", 5)], two)  # the same file, for the other trial
    assert b["state"] == "part" and [(r["out"], r["qty"]) for r in b["trial"]["rows"]] == [(4, 2)]
    with pytest.raises(Refused, match="more than that would be used"):
        close(member, b, qty=3)
    close(member, b)
    assert (find(owner, "T-1")["trial"]["state"], find(owner, "T-2")["trial"]["state"], find(owner, "T-2")["trial"]["out"]) == ("sold", "bill", 2)
    with pytest.raises(Refused, match="Only 2 of"):
        close(member, bill(member, [(E5, "", 9)], two, number="EX/2"), qty=3)
    close(member, bill(member, [(E5, "", 9)], two, number="EX/2"))
    assert find(owner, "T-2")["trial"]["state"] == "sold" and on_hand(owner)[E5] == 13
    assert [u["number"] for u in bill(member, [(E5, "", 5)])["uses"]] == ["T-1", "T-2"]
    with pytest.raises(Refused, match="Goods have gone out on this bill"):
        member.call("bills.discard", id=b["id"])


def test_a_bill_for_goods_still_in_the_store(team):
    owner, member = team
    sheet(owner, f"T-1,3,FOR TRIAL,{E5}", f"O-1,3,BOM DONE,{E5}")
    with pytest.raises(Refused, match="haven't left the store yet"):
        bill(member, A, find(owner, "T-1")["id"])
    with pytest.raises(Refused, match="isn't a trial"):
        bill(member, A, find(owner, "O-1")["id"])


def test_two_people_on_one_bill(team, together):
    owner, member = team
    b = bill(member, A)
    # The same bill uploaded by four people at once is one bill.
    ids = together(*[lambda who=who: bill(who, A, number="EX/9")["id"] for who in (owner, member) * 2])
    assert len(set(ids)) == 1
    photo(member, b, [E5] * 5 + [SUPPLY] * 5 + ["MY2N-GS-R DC24 QTY 10"] * 7)
    items = [{"line": l["id"], "qty": l["qty"]} for l in b["lines"]]
    results = together(*[lambda who=who: who.call("bills.confirm", id=b["id"], items=items, part=False) for who in (owner, member) * 3])
    assert sum(r is None for r in results) == 1 and on_hand(owner) == {E5: 15, RELAY: 130, SUPPLY: 15}
    # Changed on another phone between looking and confirming: nothing goes out unseen.
    c = bill(member, [(E5, "", 5)], number="EX/10")
    p = photo(member, c, [E5] * 5)
    member.call("bills.setPhoto", id=c["id"], photoId=p, items=[{"line": c["lines"][0]["id"], "qty": 4}])
    with pytest.raises(Refused, match="changed what is on the photos"):
        owner.call("bills.confirm", id=c["id"], items=[{"line": c["lines"][0]["id"], "qty": 5}], part=False)
    assert on_hand(owner)[E5] == 15
    # Used for a trial and dispatched at the same moment: one of them.
    sheet(owner, f"T-1,5,FOR TRIAL,{E5}")
    dispatch(owner, find(owner, "T-1")["id"])
    together(lambda: owner.call("bills.useForTrial", id=c["id"], challanId=find(owner, "T-1")["id"]), lambda: member.call("bills.confirm", id=c["id"], items=[{"line": c["lines"][0]["id"], "qty": 4}], part=True))
    now = opened(owner, c)
    assert on_hand(owner)[E5] == (6 if any(not s["undone"] for s in now["sent"]) else 10)
    assert owner.call("stock.check")["ok"]


def test_a_product_received_after_the_bill_was_read(server):
    owner, _ = server.team()
    b = bill(owner, [("NEW-77X", "Sensor", 4)])
    assert b["lines"][0]["product"] is None
    receive(owner, confirmed_invoice(owner, "IN-2", [{"productCode": "NEW-77X", "description": "", "orderedQty": 10}]))
    assert opened(owner, b)["lines"][0]["product"]["onHand"] == 10
    photo(owner, b, ["NEW-77X"] * 4)
    send(owner, b)
    assert on_hand(owner) == {"NEW-77X": 6} and owner.call("stock.check")["ok"]
    # What Stockroom never counted stays out of the count.
    c = bill(owner, [("UNKNOWN-5Z", "", 2)], number="EX/3")
    photo(owner, c, ["UNKNOWN-5Z"] * 2)
    send(owner, c)
    assert on_hand(owner) == {"NEW-77X": 6} and opened(owner, c)["state"] == "done"
