"""Reading the company's own bills, and telling the products of a bill from the labels on a photo."""

import pytest

from backend.rules.bill import is_certain, match_trial, product_for, read_bill
from backend.rules.identify import gtins, identify, which
from backend.rules.pdf_text import pdf_with_places
from backend.rules.reconcile import loose_code

from .tally import A, tally_bill


def read(data: bytes) -> dict:
    text, heading, pages = pdf_with_places(data)
    return read_bill({"full": text, "heading": heading}, pages)


def lines(b: dict) -> list[tuple]:
    return [(l["code"], l["qty"]) for l in b["lines"]]


SERIALS = [("E5CC-QX2ASM-800", "Temperature Controller", 5, ["24725H1", "23725H2", "23725H3", "25725H1"], ["22725H1"]), ("ASD-A3-0421-M", "Servo Drive 400W", 2, ["A30421M0W00000012", "A30421M0W00000011"])]
MANY = [(f"XB-{1000 + i * 7}{'AKLMR'[i % 5]}", f"Panel Part {i}", 1 + i % 9) for i in range(18)]


@pytest.mark.parametrize("items,more", [(A, {}), (SERIALS, {}), (A, {"copies": 3}), (A, {"total": False}), (MANY, {}), (A, {"unit": "Pcs"}), ([("NBC-R4AC/1,0-94Z/R4AC", "Patch Cable 1M", 30), ("FL SWITCH 1016N", "Industrial Switch", 3)], {})])
def test_a_bill_from_tally(items, more):
    b = read(tally_bill(items, **more))
    assert (b["number"], b["date"], b["customer"], b["seller"]) == ("EX/26-27/0123", "2026-12-24", "ACME CONTROLS", "EXAMPLE AUTOMATION")
    assert lines(b) == [(i[0], i[2]) for i in items]
    assert is_certain(b) == more.get("total", True)  # without a total to compare with, a person looks at it first


def test_serial_numbers_and_descriptions_stay_with_their_product():
    first, second = read(tally_bill(SERIALS))["lines"]
    assert first["serials"] == ["24725H1", "23725H2", "23725H3", "25725H1", "22725H1"] and first["description"] == "Temperature Controller"
    assert second["serials"] == ["A30421M0W00000012", "A30421M0W00000011"]


def test_quantities_that_are_not_single_units_are_left_to_a_person():
    b = read(tally_bill([("LAN-5M", "Cable", 4)], unit="Box"))
    assert b["lines"][0]["qty"] is None and b["lines"][0]["printed"]["quantity"] == 4 and not is_certain(b)


@pytest.mark.parametrize("buyer", ["M/s Lotus Panels", "Royal & Sons Pvt. Ltd.", "3S CONTROLS (SURAT)", "A1 Solutions"])
def test_customers_names(buyer):
    assert read(tally_bill(A, buyer=buyer))["customer"] == buyer.removeprefix("M/s ")


SCANNED = {
    "header": """
Tax Invoice (ORIGINAL FOR RECIPIENT)
EXAMPLE AUTOMATION                                             Invoice No.                            Dated
12, Sample Estate, Near Example Bridge                                EX/26-27/22513                   24-Dec-26
Vadodara 390001                                                                Delivery Note                          Mode/Terms of Payment
GSTIN/UIN: 24ABCDE1234F1Z5                                                                               30 Days
State Name : Gujarat, Code : 24                                         Buyer's Order No.                   Dated
PO-7781                            20-Dec-26
Consignee (Ship to)
SCANNED CUSTOMER
Plot 45, Sample GIDC, Phase 2
GSTIN/UIN           1 24ZYXWV9876K1Z3
Buyer (Bill to)
SCANNED CUSTOMER
Plot 45, Sample GIDC, Phase 2
GSTIN/UIN           1 24ZYXWV9876K1Z3
ql                        Description of Goods                HSN/SAC         Quantity              Rate       per                        Amount
""",
    "items": """
Sl                        Description of Goods                HSN/SAC         Quantity              Rate       per                        Amount
1      OMRON E5CC-QX2ASM-800 Temp Controller 85383000              4 Nos               100.00 Nos                              400.00
2  MY2N-GS-R DC24                                 85389000           25 Nos             100.00 Nos                        2500.00
Relay
Output CGST 9%                                                                                              45.00
Output SGST 9%                                                                                              45.00
Total                   29 Nos                                           Rs. 1,180.00
""",
}


def test_a_scanned_bill_as_the_phone_reads_it():
    b = read_bill({"full": "\n".join(SCANNED.values()), **SCANNED})
    assert (b["number"], b["date"], b["customer"], b["seller"], b["total"]) == ("EX/26-27/22513", "2026-12-24", "SCANNED CUSTOMER", "EXAMPLE AUTOMATION", 29)
    assert lines(b) == [("E5CC-QX2ASM-800", 4), ("MY2N-GS-R DC24", 25)]


# --------------------------------------------------------------- which product


def product(code: str, name: str = "") -> dict:
    return {"key": f"code:{loose_code(code)}", "codes": [loose_code(code)], "code": code, "name": name}


STOCK = [product(c) for c in ("E5CC-QX2ASM-800", "E5CC-QX2ASM-802", "E5CC-QX2ASM", "MY2N-GS-R DC24", "S8VK-C12024")] + [{"key": "name:CABLE", "codes": [loose_code("CABLE")], "code": "", "name": "CABLE"}]


@pytest.mark.parametrize(
    "code,description,want",
    [
        ("E5CC-QX2ASM-800", "", "E5CC-QX2ASM-800"), ("OMRON E5CC-QX2ASM-802 Controller", "", "E5CC-QX2ASM-802"), ("MY2N-GS-R DC24", "Relay", "MY2N-GS-R DC24"), ("RELAY", "MY2N-GS-R DC24 24VDC", "MY2N-GS-R DC24"),
        ("LAN CABLE 5 MTR", "", None), ("NOT-HERE-1", "", None), ("KIT", "E5CC-QX2ASM-800 AND E5CC-QX2ASM-802", None),
    ],
)
def test_the_product_a_line_sells(code, description, want):
    found = product_for({"code": code, "description": description}, STOCK)
    assert (found and found["code"]) == want


def test_a_product_without_a_code_is_found_by_its_whole_name():
    assert product_for({"code": "CABLE", "description": ""}, STOCK)["key"] == "name:CABLE"


def pairs(bill: list[str], goods: list[str]) -> list[tuple[str | None, bool]]:
    rows = [{"id": str(n), "code": code, "description": "", "productKey": None} for n, code in enumerate(bill)]
    found = match_trial(rows, [{"key": loose_code(g), "model": g, "productKey": None} for g in goods])
    return [(bill[int(found[k]["line"])], found[k]["sure"]) if (k := loose_code(g)) in found else (None, False) for g in goods]


def test_a_bill_and_a_trial_spell_a_product_differently():
    assert pairs(["E5CC-QX2ASM-802", "E5CC-QX2ASM-800"], ["E5CC-QX2ASM-800"]) == [("E5CC-QX2ASM-800", True)]
    assert pairs(["OMRON E5CC-QX2ASM-800 Controller", "ASD-A3-0421-M"], ["ASD-A3-0421-M", "E5CC-QX2ASM-800"]) == [("ASD-A3-0421-M", True), ("OMRON E5CC-QX2ASM-800 Controller", True)]
    # Offered, and marked for a person to check.
    assert pairs(["FL SWITCH 1016N", "S8VK-C12024"], ["FL SWICH 1016N", "S8VK-C12024/ED2"]) == [("FL SWITCH 1016N", False), ("S8VK-C12024", False)]
    assert pairs(["SCM-US48I"], ["SCM-US48I", "SCM-US48N"]) == [("SCM-US48I", True), (None, False)]
    assert pairs(["Cable tie"], ["TMH4-N2C-L"]) == [(None, False)]


# ---------------------------------------------------------------- on a photo


def good(id: str, code: str, **more) -> dict:
    return {"id": id, "codes": [loose_code(code)], "barcodes": [], "perBox": None, "left": 100, **more}


GOODS = [good("a", "E5CC-QX2ASM-800"), good("b", "S8VK-C12024", barcodes=["4006381333931"]), good("c", "MY2N-GS-R DC24", perBox=10)]
OTHERS = {loose_code(c): c for c in ("S8VK-C12024-B1", "E2B-S08KN04-WP-C1")}


@pytest.mark.parametrize(
    "text,codes,want",
    [
        ("OMRON\nE5CC-QX2ASM-800\nTEMP. CONTROLLER", [], ("a", "code", "")),
        ("omron ESCC QX2ASM-8O0", [], ("a", "code", "")),  # S for 5, O for 0
        ("mee ES5CC-QX2ASM-8O00", [], ("a", "code", "")),  # one character read twice, as a letter and as a digit
        ("ES5CC-QX2ASM-802", [], ("a", "near", "E5CC-QX2ASM-802")),
        ("smudge", ["4006381333931 04826K        26080412000266023-012824161-0YWJM7000001"], ("b", "barcode", "")),
        ("MODEL E5CC-\nQX2ASM-800", [], ("a", "code", "")),  # broken over two lines
        ("S8VK-C12024-B1 POWER SUPPLY", [], (None, "other", "S8VK-C12024-B1")),  # the longer code is the label's
        ("E2B-S08KN04-WP-C1", [], (None, "other", "E2B-S08KN04-WP-C1")),
        ("E5CC-QX2ASM-802 24VDC", [], ("a", "near", "E5CC-QX2ASM-802")),  # another product, or misread
        ("FRAGILE THIS SIDE UP", [], (None, "", "")),
        ("", [], (None, "", "")),
    ],
)
def test_one_label(text, codes, want):
    assert tuple(which(text, codes, GOODS, OTHERS)) == want


def test_product_numbers_in_barcodes():
    assert gtins("4006381333931") == {"4006381333931"} and gtins("(01)04006381333931(21)ABC") == {"4006381333931"}
    assert gtins("4006381333932") == set() and gtins("26080412000266023") == set() and gtins("SN 012824161") == set()


def seen(labels: list, boxes: int = 0, text: str = "", goods: list[dict] = GOODS) -> dict:
    """`labels`: what each says, or (what it says, what its barcode holds)."""
    both = [(l, "") if isinstance(l, str) else l for l in labels]
    return identify({"text": text, "labels": [{"text": t, "codes": [c] if c else []} for t, c in both], "codes": [], "boxes": boxes}, goods, OTHERS)


def counts(found: dict) -> dict:
    return {i["id"]: i["qty"] for i in found["items"]}


def test_counting_a_photo():
    # Labels that couldn't be read count as the product when the photo shows only that one, and a person confirms it.
    three = seen(["E5CC-QX2ASM-800", "smudge", "E5CC-QX2ASM-800"])
    assert three["items"] == [{"id": "a", "boxes": 3, "perBox": 1, "perBoxFrom": "assumed", "qty": 3}] and three["unread"] == 1 and three["counted"]
    assert seen(["E5CC-QX2ASM-800"], boxes=6)["items"][0]["qty"] == 6
    # The model sees a box with two stickers as one.
    stickers = {"text": "", "labels": [{"text": "E5CC-QX2ASM-800", "codes": []}, {"text": "smudge", "codes": []}, {"text": "E5CC-QX2ASM-800", "codes": []}], "codes": [], "boxes": 2}
    assert identify({**stickers, "sure": True}, GOODS, OTHERS)["items"][0]["qty"] == 2
    assert identify(stickers, GOODS, OTHERS)["items"][0]["qty"] == 3
    # With two products in it they don't.
    two = seen(["E5CC-QX2ASM-800", "smudge", "S8VK-C12024"], boxes=6)
    assert [(i["id"], i["qty"]) for i in two["items"]] == [("a", 1), ("b", 1)] and two["unread"] == 1 and not two["counted"]
    # A box holds what its label prints, or what it held when it was received.
    assert seen(["MY2N-GS-R DC24\nQTY 5 PCS"] * 2)["items"] == [{"id": "c", "boxes": 2, "perBox": 5, "perBoxFrom": "printed", "qty": 10}]
    assert seen(["MY2N-GS-R DC24"] * 2)["items"] == [{"id": "c", "boxes": 2, "perBox": 10, "perBoxFrom": "known", "qty": 20}]
    # Four single ones for a bill of four, though they once came ten to a carton.
    assert seen(["MY2N-GS-R DC24"] * 4, goods=[good("c", "MY2N-GS-R DC24", perBox=10, left=4)])["items"][0]["qty"] == 4
    # No label found by its shape: the whole photo's text is used.
    assert [i["id"] for i in seen([], text="S8VK-C12024\nE5CC-QX2ASM-800")["items"]] == ["a", "b"]
    assert seen([], text="nothing here") == {"items": [], "unknown": [], "unread": 0, "counted": False}
    # A look-alike is never counted by itself.
    odd = seen(["E5CC-QX2ASM-800", "E5CC-QX2ASM-802"])
    assert [(i["id"], i["qty"]) for i in odd["items"]] == [("a", 1)] and odd["unknown"] == [{"read": "E5CC-QX2ASM-802", "boxes": 1, "like": "a", "qty": 1}]
    # Two of them are one question, however they were read.
    odd = seen(["E5CC-QX2ASM-802", "E5CC-QX2ASM-801 24VDC", "E5CC-QX2ASM-802"])
    assert odd["items"] == [] and odd["unknown"] == [{"read": "E5CC-QX2ASM-802, E5CC-QX2ASM-801", "boxes": 3, "like": "a", "qty": 3}]


def test_the_same_barcode_number_is_the_same_product():
    one, two = "5901234123457", "4012345678901"
    assert gtins(one) and gtins(two)
    # One label that was read tells what the others with its number are, with other products around.
    assert counts(seen([("E5CC-QX2ASM-800", one), ("smudge", one), ("", f"{one} 04826K"), "S8VK-C12024"])) == {"a": 3, "b": 1}
    # That holds for a label read one character off, too.
    assert counts(seen([("E5CC-QX2ASM-800", one), ("E5CC-QX2ASM-80", one)])) == {"a": 2}
    # Where none was read for sure, it is one question for all of them.
    asked = seen([("E5CC-QX2ASM-802", one), ("smudge", one), ("", one)])
    assert asked["items"] == [] and asked["unread"] == 0 and asked["unknown"] == [{"read": "E5CC-QX2ASM-802", "boxes": 3, "like": "a", "qty": 3}]
    # Labels of two products with one number: it tells nothing.
    odd = seen([("E5CC-QX2ASM-800", one), ("S8VK-C12024", one), ("smudge", one)])
    assert counts(odd) == {"a": 1, "b": 1} and odd["unread"] == 1
    # A label that can't be read, with a number of its own, is perhaps another product, so it isn't counted.
    other = seen([("E5CC-QX2ASM-800", one), ("smudge", two)])
    assert counts(other) == {"a": 1} and other["unread"] == 1 and not other["counted"]
    # A known number against the print: a person has to look.
    assert which("E5CC-QX2ASM-800", ["4006381333931"], GOODS, OTHERS).how == ""


def test_goods_that_are_not_on_the_bill_are_named():
    wrong = seen(["TYPE 3G3MX2-A4040-V2\nINVERTER"] * 3 + ["smudge"])
    assert wrong["items"] == [] and wrong["unread"] == 1 and wrong["unknown"] == [{"read": "3G3MX2-A4040-V2", "boxes": 3, "like": None, "qty": 3}]
    # A single one can be misread, so it isn't named.
    assert seen(["TYPE 3G3MX2-A4040-V2\nINVERTER"])["unread"] == 1
