"""What a challan's STATUS remark is taken to mean, as finance writes it: in a hurry, in capitals and misspelled."""

import pytest

from backend.rules.challan_sheet import parse_csv, parse_register
from backend.rules.remark import read_remark
from backend.rules.trial import goods_of, same_company, state_of, add_up

KNOWN = {"13", "1-201", "CH-7"}
"""Challans the team has, for remarks that name one."""

REMARKS = {
    "bill": [
        ("BILL DONE   (5-6-26)", 1, "X"), ("BILL DONE TO SUNRISE CONTROLS (8-6-26)", 2, "LOTUS PANELS"), ("BILL DONE (9-6-26)", 5, ""), ("BIL DONE", 1, ""),
        ("BILLDONE", 1, ""), ("Bill-done", 1, ""), ("BIIL DNE 5/6", 1, ""), ("BILLED", 1, ""), ("Biled on 5-6-26", 1, ""), ("INVOICE DONE", 1, ""),
        ("INV NO 26-27/143", 1, ""), ("BILL NO. 143 DT 5-6-26", 1, ""), ("TAX INVOICE MADE", 1, ""), ("FOR TRIAL, BILL DONE (5-6-26)", 1, ""),
        ("TRIAL OK. BILL DONE", 1, ""), ("BILL HAS BEEN DONE", 1, ""), ("SOLD", 1, ""), ("BILL D0NE", 1, ""), ("BILL COMPLETED", 1, ""), ("BILL DONE 2 NOS", 2, ""),
        ("E-INVOICE DONE", 1, ""),
    ],
    "trial": [
        ("FOR TRIAL", 1, ""), ("FOR TRAIL", 1, ""), ("for trail", 1, ""), ("TRAIL BASIS", 1, ""), ("ON TRIL", 1, ""), ("WILL GET BACK", 1, ""), ("GIVEN ON LOAN", 1, ""),
        ("DEMO UNIT", 1, ""), ("for testing", 1, ""), ("1 is in Marble Automation and 1 is in Crest Laser", 8, "BLUEBIRD"), ("2 nos lying at customer site", 2, ""),
        ("FOR TRAIL (WILL GET BACK)", 1, ""), ("TO BE RETURNED", 1, ""), ("WILL RETURN AFTER 15 DAYS", 1, ""), ("SAMPLE", 1, ""), ("UNDER TRIAL", 1, ""),
        ("TRIAL GOING ON", 1, ""),
    ],
    "rts": [
        ("MATERIAL RETURN (RTS)", 1, "ACME LTD"), ("RTS", 1, ""), ("R.T.S.", 1, ""), ("R T S", 1, ""), ("MATERIAL RETRUN", 1, ""), ("MATERIAL RETURNED", 1, ""),
        ("Return to store", 1, ""), ("RETURNED TO STORE 5-6-26", 1, ""), ("CAME BACK", 1, ""), ("RECD BACK 5/6", 1, ""), ("TRIAL DONE MATERIAL RETURNED", 1, ""),
        ("RTS DONE", 1, ""), ("RETURN", 1, ""), ("GOT IT BACK", 1, ""), ("RTS AGAINST CH NO 13", 1, ""), ("RETURN AGAINST CHALLAN NO. 1-201", 1, ""),
        ("ACME MATERIAL RETURN (RTS)", 1, "ACME LTD"), ("2 NOS RETURN", 2, ""),
    ],
    None: [
        ("BILL DONE 2 NOS", 5, ""), ("BILL PENDING", 1, ""), ("BILL NOT DONE", 1, ""), ("BILL TO BE DONE", 1, ""), ("BILL WILL BE DONE TOMORROW", 1, ""),
        ("TO BE BILLED", 1, ""), ("NOT BILLED", 1, ""), ("PROFORMA INVOICE DONE", 1, ""), ("BILL CANCELLED", 1, ""), ("BILL DONE?", 1, ""), ("BILL TO GIVE", 1, ""),
        ("PARTIAL BILL DONE", 4, ""), ("4 RETURN 6 BILL DONE", 10, ""), ("BILL", 1, ""), ("REPLACEMENT AGAINST INV NO 123", 1, ""), ("NO BILL", 1, ""),
        ("TRIAL DONE", 1, ""), ("TRIAL SUCCESSFUL", 1, ""), ("TRIAL CANCELLED", 1, ""), ("TRIAL, NOT RETURNED YET", 1, ""), ("RTS AGAINST CH NO 999", 1, ""),
        ("YOUR MATERIAL RETURN AGAINST CH-SA-26-100 D-1/2/26", 3, "SAMPLE AUTOMATION (SURAT)"),
        ("GLASSCO MATERIAL RETURN AGINST GATE PASS NO- GP/1234567890 DATE-1-2-25", 2, "GLASSCO SCIENTIFIC LTD"), ("ACME MATERIAL RETURN", 1, "ACME LTD"),
        ("RETURN TO SUPPLIER", 1, ""), ("RTS TO THE MAKER", 1, ""), ("RETURN PENDING", 1, ""), ("NOT RETURNED", 1, ""), ("RETURNABLE", 1, ""),
        ("RETURNABLE IF DEFECTIVE", 1, ""), ("NON RETURNABLE", 1, ""), ("SALE RETURN", 1, ""), ("2 NOS RETURN", 5, ""), ("HALF MATERIAL RETURN", 4, ""),
        ("RETURNED FOR REPAIR", 1, ""), ("BOM DONE  (USE IN PANEL)", 3, ""), ("CC CLEAR (BOM DONE)", 1, ""), ("", 1, ""), ("   ", 1, ""), ("-", 1, ""), ("6-4-26", 1, ""),
        ("DONE", 1, ""), ("DELIVERED", 1, ""), ("URGENT", 1, ""), ("REPAIR", 1, ""), ("REPLACEMENT", 1, ""), ("FOR TRAINING", 1, ""), ("RETAIL", 1, ""),
        ("SIMPLE", 1, ""), ("CREDIT NOTE", 1, ""), ("PAYMENT RECEIVED", 1, ""), ("ट्रायल", 1, ""), ("SENT BY COURIER", 1, ""), ("BILL DONE BUT 1 RETURN", 2, ""),
        ("NO REMARK", 1, ""), ("INVOICE PENDING", 1, ""), ("CHALLAN CLOSED", 1, ""),
    ],
}


@pytest.mark.parametrize("kind,remark,qty,company", [(kind, *case) for kind, cases in REMARKS.items() for case in cases])
def test_remark(kind, remark, qty, company):
    said = read_remark(remark, qty, company, lambda number: number in KNOWN)
    assert said.kind == kind, said
    # Whenever a person has to say, they are told why.
    assert said.kind or said.why


def test_a_hint_is_only_a_hint():
    """What the popup offers first. None of these is acted on until a person confirms it."""
    hints = {"BILL PENDING": "trial", "TRIAL DONE": "trial", "BOM DONE (USE IN PANEL)": "other", "YOUR MATERIAL RETURN": "other", "SALE RETURN": "rts", "": None}
    got = {r: read_remark(r, 1, "ACME", lambda n: False) for r in hints}
    assert all(said.kind is None for said in got.values())
    print({r: s.hint for r, s in got.items()})


def rows_of(*rows: str) -> dict[str, dict]:
    head = "DATE,CHALLAN NO,COMPANY NAME,MODAL NO,LOT NO / S/N.: ,QTY,STATUS,SALES TEAM NAME"
    parsed = parse_register([{"n": n, "cells": cells} for n, cells in enumerate(parse_csv("\n".join([head, *rows])), start=1)])
    return {c["number"]: {l["model"]: l for l in c["lines"]} for c in parsed["challans"]}


def test_rows_with_remarks_of_their_own():
    """Four of ten came back and six were billed, each on a row of its own."""
    lines = rows_of("01-12-2026,1,ACME,AB-100,,4,RTS,RAVI", "01-12-2026,1,ACME,AB-100,,6,BILL DONE,RAVI", "01-12-2026,1,ACME,CD-200,,2,BILL DONE,RAVI")["1"]
    assert lines["AB-100"]["qty"] == 10 and [(s["remark"], s["qty"]) for s in lines["AB-100"]["said"]] == [("RTS", 4), ("BILL DONE", 6)]
    assert [(s["remark"], s["qty"]) for s in lines["CD-200"]["said"]] == [("BILL DONE", 2)]


def test_a_remark_on_the_first_row_only():
    # Nobody repeats it in this sheet: it is about the whole challan.
    lines = rows_of("01-12-2026,1,ACME,AB-100,,4,RTS,RAVI", "01-12-2026,1,ACME,CD-200,,6,,RAVI")["1"]
    assert not lines["AB-100"].get("said") and not lines["CD-200"].get("said")
    # Other challans repeat it on every row, so the empty one really says nothing.
    lines = rows_of("01-12-2026,1,ACME,AB-100,,4,RTS,RAVI", "01-12-2026,1,ACME,CD-200,,6,,RAVI", "01-12-2026,2,ACME,AB-100,,1,BILL DONE,RAVI", "01-12-2026,2,ACME,CD-200,,1,BILL DONE,RAVI")["1"]
    assert [(s["remark"], s["qty"]) for s in lines["CD-200"]["said"]] == [("", 6)]


# ------------------------------------------------------------------ arithmetic


@pytest.mark.parametrize(
    "sent,back,sold,said,want",
    [
        # (sent, came back, sold, what the register says) -> (sent, back, sold, used, out, only told by the register, to bill)
        (10, 0, 0, {"trial": 10}, (10, 0, 0, 0, 10, 0, 0)),
        (10, 4, 0, {"trial": 10}, (10, 4, 0, 0, 6, 0, 0)),
        (10, 4, 6, {"bill": 10}, (10, 4, 6, 0, 0, 0, 0)),
        (10, 0, 0, {"rts": 4, "bill": 6}, (10, 4, 0, 0, 6, 4, 6)),
        (10, 4, 0, {"rts": 4, "bill": 6}, (10, 4, 0, 0, 6, 0, 6)),  # written down here and in the register: once
        (10, 0, 6, {"rts": 10}, (10, 4, 6, 0, 0, 4, 0)),  # what was sold can't come back too
        (10, 0, 0, {"rts": 10}, (10, 10, 0, 0, 0, 10, 0)),
        (3, 4, 0, {"trial": 3}, (4, 4, 0, 0, 0, 0, 0)),  # the register's quantity was lowered below what came back
        (5, 0, 0, {"other": 5}, (5, 0, 0, 5, 0, 0, 0)),
        (0, 0, 0, {"bill": 5}, (0, 0, 0, 0, 0, 0, 0)),  # not packed
    ],
)
def test_where_the_goods_are(sent, back, sold, said, want):
    g = goods_of(sent, back, sold, said)
    assert tuple(g) == want
    assert g.sent == g.back + g.sold + g.used + g.out


def test_states():
    def state(*lines, gone=True, unclear=0):
        return state_of(gone, add_up([goods_of(*l) for l in lines]), unclear)

    assert state((10, 0, 0, {"trial": 10}), gone=False) == "to-pack"
    assert state((10, 0, 0, {"trial": 10})) == "out"
    assert state((10, 4, 0, {"trial": 10})) == "part-returned"
    assert state((10, 4, 0, {"trial": 10}), (2, 0, 2, {"trial": 2})) == "part-sold"
    assert state((10, 4, 0, {"bill": 10})) == "bill"
    assert state((10, 4, 6, {"bill": 10})) == "sold"
    assert state((10, 10, 0, {"trial": 10})) == "returned"
    assert state((0, 0, 0, {"trial": 0}), unclear=1) == "unclear"


@pytest.mark.parametrize(
    "a,b,same",
    [
        ("SUNRISE TECH", "Sunrise Technologies Pvt. Ltd.", True), ("LOTUS ENG. & CONSULTANCY", "Lotus Engineering and Consultancy", True), ("ACME", "M/s Acme", True), ("Acme (Surat)", "ACME", True), ("BLUEBIRD", "BLUBIRD", True),
        ("GRAND ENTERPRISES", "GRAND TRADERS", False), ("ACME CONTROLS", "BETA CONTROLS", False), ("SHREE AUTOMATION", "SHREE ELECTRICALS", False), ("", "ACME", False), ("", "", False),
    ],
)
def test_same_customer(a, b, same):
    assert same_company(a, b) == same_company(b, a) == same
