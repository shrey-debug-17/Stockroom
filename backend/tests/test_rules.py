"""The rules, as the TypeScript tests checked them. Values are made up; only layouts are real."""

import pytest

from backend.rules.challan_sheet import lots_of, model_key, parse_csv, parse_register, sheet_date, status_kind
from backend.rules.dates import find_dates, format_day, is_iso_date
from backend.rules.label_parser import parse_label
from backend.rules.quantity import normalise_unit, quantity_from_label, suggest_total
from backend.rules.reconcile import (
    allocate, balance_of, codes_of, compare_codes, compare_line, group_lines, invoice_spelling, line_for_label,
    progress_of, reconcile, stock_identity, stock_key,
)
from backend.rules.supplier import monogram, supplier_key, website_domain


@pytest.mark.parametrize(
    "text,iso",
    [
        ("14-12-2026", "2026-12-14"), ("14/12/26", "2026-12-14"), ("14.12.2026", "2026-12-14"), ("14-Dec-26", "2026-12-14"),
        ("14th December 2026", "2026-12-14"), ("Dec 14, 2026", "2026-12-14"), ("2026-12-14", "2026-12-14"),
        ("12/25/2026", "2026-12-25"), ("03-04-2026", "2026-04-03"),
    ],
)
def test_reads_dates(text, iso):
    assert find_dates(text)[0].iso == iso


def test_rejects_impossible_dates_and_financial_years():
    assert find_dates("31-02-2026") == []
    assert find_dates("AUTO/26-27/3316") == []
    assert not is_iso_date("2026-02-30")
    assert format_day("2026-12-14") == "14-12-2026"


def test_carton_quantities():
    assert suggest_total(10, 3) == 30
    assert suggest_total(0.1, 3) == 0.3
    assert quantity_from_label({"quantity": 10, "unit": "EA"}, 3) == {"unitsPerBox": 10, "perBoxSource": "printed", "boxes": 3, "total": 30}
    assert quantity_from_label(None, 4) == {"unitsPerBox": 1, "perBoxSource": "assumed", "boxes": 4, "total": 4}
    assert quantity_from_label({"quantity": 5, "unit": "SETS"})["perBoxSource"] == "assumed"
    assert quantity_from_label({"quantity": 5, "unit": None})["unitsPerBox"] == 5
    assert {normalise_unit(u) for u in ["EA", "Nos.", "pcs", "Units", "Unit"]} == {"units"}
    assert normalise_unit("Box") == "boxes"


def test_reconciliation():
    assert balance_of(20, 10) == {"ordered": 20, "received": 10, "pending": 10, "excess": 0}
    assert balance_of(20, 25) == {"ordered": 20, "received": 25, "pending": 0, "excess": 5}
    result = reconcile(
        [{"id": "a", "orderedQty": 20}, {"id": "b", "orderedQty": 20}],
        [
            {"invoiceLineId": "a", "status": "confirmed", "total": 12},
            {"invoiceLineId": "a", "status": "voided", "total": 100},
            {"invoiceLineId": None, "status": "confirmed", "total": 100},
        ],
    )
    assert result["a"]["received"] == 12 and result["a"]["pending"] == 8
    assert result["b"]["received"] == 0 and result["b"]["pending"] == 20
    assert progress_of(list(result.values())) == "partial"
    assert compare_codes("B2PB-B1D", "b2pb b1d") == "exact"
    assert compare_codes("B2PB-B1D", "82PB-B1D") == "similar"
    assert compare_codes("B2PB-B1D", "CSTC-E80LN") == "different"
    assert compare_codes("B2PB-B1D", "") == "unknown"


def test_product_labels():
    assert parse_label("Autonics\nCURRENT TRANSFORMER (CT)\nCSTC-E80LN\nQTY: 10 EA\nMADE IN KOREA") == {
        "productCode": "CSTC-E80LN", "productName": "CURRENT TRANSFORMER (CT)", "manufacturer": "", "batchCode": "",
        "printed": {"quantity": 10, "unit": "units"},
    }
    assert parse_label("Make: Autonics\nDescription: Push button switch\nModel No: B2PB-B1D\nLot No. 26L-0419\nQ'ty 20 PCS\n24VDC 5A") == {
        "productCode": "B2PB-B1D", "productName": "Push button switch", "manufacturer": "Autonics", "batchCode": "26L-0419",
        "printed": {"quantity": 20, "unit": "units"},
    }
    assert parse_label("B2PB-B1D\n24VDC\n14-12-2026")["printed"] is None
    bag = "\n".join([
        "Name and address of importer and packer :", "Omron Automation Private Limited",
        "6th Floor, B-Block, Sewa Tower, Plot No.19, Sector -18, Udyog Vihar,", "Maruti Industrial Complex, Gurugram, Haryana 122008",
        "Code : E2B 2076A", "Description : E2B-S08KN04-WP-C1 2M OMI", "Name of the product : PROXIMITY SENSOR(PROXIMITY SENSOR)",
        "Quantity : 1 Unit", "MRP Rs : Rs.1618.00 ( Incl of all taxes )", "Manufactured by : OMI SWITCH(OES) (99686)",
        "Date of Manufacture : Oct-26", "Invoice No.: N60871IN", "TYPE E2B-S08KN04-WP-C1", "PROXIMITY SENSOR 2m",
        "VOLTS.10 to 30 VDC Class2", "QTY. 1", "LOT No. 19X26HI",
    ])
    found = parse_label(bag)
    assert (found["productCode"], found["productName"], found["batchCode"], found["printed"]) == (
        "E2B-S08KN04-WP-C1", "PROXIMITY SENSOR", "19X26HI", {"quantity": 1, "unit": "units"})
    # As the phone actually read it: the start of lines lost, 0 and 8 read as O and B.
    photo = "Ler prot No.8, Sq,\nTG uriaram, Haryana $1004\nE2B 2076A\nTiption        : E2B-SOBKNO4-WP-C1 2M oMI\n:          the product : PROXIMITY SENSOR(PROXIMITY SENSOR)\nQuantity             $1 Unit\nMRP Rs            1 Rs.1618.00 (Incl of all taxes )"
    found = parse_label(photo)
    assert (found["productCode"], found["productName"], found["printed"]) == ("E2B-SOBKNO4-WP-C1", "PROXIMITY SENSOR", {"quantity": 1, "unit": "units"})
    assert parse_label("Code : E2B 2076A\nQuantity : 1 Unit")["productCode"] == "E2B 2076A"
    stack = "SSPC1-35-E\nEquipment Name POWER CONTROLLERS\nSPC1-35-E\narthame POW\nSPC1-35-E\nname POWER CONTROLLERS"
    found = parse_label(stack)
    assert (found["productCode"], found["productName"]) == ("SPC1-35-E", "POWER CONTROLLERS")
    assert parse_label("SPC1-35-E\nEquipment Name: POWER CONTROLLERS\nPower 220VAC")["productName"] == "POWER CONTROLLERS"


def test_challan_register():
    csv = "\r\n".join([
        "DATE,CHALLAN NO,COMPANY NAME,MODAL NO,LOT NO / S/N.: ,QTY,STATUS,SALES TEAM NAME",
        "02-04-2026,1-101,ACME CONTROLS,AB-1000,S100,2,BILL DONE   (6-4-26),RAVI",
        "02-04-2026,1-101,ACME CONTROLS,AB-1000 ,S101,,BILL DONE   (6-4-26),RAVI",
        "02-04-2026,1-101,ACME CONTROLS,CD-20 (12345),,1,BILL DONE   (6-4-26),RAVI",
        '03-04-2026,2,BETA PANELS,K8-PM2,"19825M,6",10,MATERIAL RETURN (RTS),ASHA',
        '03-04-2026,2,BETA PANELS,K8-PM3,"20825M,4",,MATERIAL RETURN (RTS),ASHA',
        "04-04-2026,3,GAMMA LTD,XY-1,L1,1,1 is at site,ASHA",
        "04-04-2026,3,GAMMA LTD,XY-2,,,1 is at site,ASHA",
        "31-13-2026,4,BAD DATE LTD,ZZ-1,,1,,ASHA",
        ",,,,,,,",
    ])
    parsed = parse_register([{"n": i + 1, "cells": cells} for i, cells in enumerate(parse_csv(csv))])
    challans = parsed["challans"]
    assert parsed["problems"] == ['Row 9 (challan 4): the date "31-13-2026" couldn\'t be read. Write it like 02-04-2026.']
    assert [[c["number"], c["date"], c["company"], c["statusKind"], c["salesPerson"]] for c in challans] == [
        ["1-101", "2026-04-02", "ACME CONTROLS", "billed", "RAVI"],
        ["2", "2026-04-03", "BETA PANELS", "returned", "ASHA"],
        ["3", "2026-04-04", "GAMMA LTD", "trial", "ASHA"],
    ]
    assert [[l["model"], l["qty"], l["serials"], l["rows"]] for l in challans[0]["lines"]] == [
        ["AB-1000", 2, ["S100", "S101"], [2, 3]],
        ["CD-20 (12345)", 1, [], [4]],
    ]
    assert challans[0]["lines"][1]["key"] == model_key("CD-20")
    assert [[l["model"], l["qty"]] for l in challans[1]["lines"]] == [["K8-PM2", 6], ["K8-PM3", 4]]
    assert [l["qty"] for l in challans[2]["lines"]] == [None, None]
    assert challans[2]["lines"][0]["note"] == "One quantity (1) is written for XY-1, XY-2. Write each model's quantity in the sheet."
    assert [status_kind(s) for s in ["FOR TRIAL", "for trail", "WILL GET BACK", "given on loan", "DEMO UNIT", "for testing"]] == ["trial"] * 6
    assert status_kind("1 is in kalin Technology and 1 is in Tulasi Laser") == "trial"
    assert status_kind("2 nos lying at customer site") == "trial"
    assert status_kind("RETURNABLE IF DEFECTIVE") == "other"
    assert status_kind("FOR TRIAL, BILL DONE (5-6-26)") == "billed"
    assert status_kind("MATERIAL RETURN (RTS)") == "returned"
    assert sheet_date(46114) == "2026-04-02"
    assert sheet_date("2/4/26") == "2026-04-02"
    assert lots_of("24725HI:1 / 23725HI:2/22725HI:1") == [{"lot": "24725HI", "qty": 1}, {"lot": "23725HI", "qty": 2}, {"lot": "22725HI", "qty": 1}]
    assert "No heading row" in parse_register([{"n": 1, "cells": ["Name", "Amount"]}])["problems"][0]


def test_stock_identity():
    line = {"productCode": "3G3MX2-A4015-V2", "description": "3G3MX2-A4015-V2 INVERTER 1.5KW"}
    assert stock_identity({"code": "3G3MX2-A4015-VV2", "name": "NOT FOR RETAIL SALE"}, line) == {"code": "3G3MX2-A4015-V2", "name": "INVERTER 1.5KW"}
    assert stock_identity({"code": "3G3MX2-A4O15-V2", "name": ""}, line)["code"] == "3G3MX2-A4015-V2"
    seller = {"productCode": "E2B 2076A", "description": "E2B-S08KN04-WP-C1 2M OMI"}
    assert stock_identity({"code": "E2B-S08KN04-WP-C1", "name": "PROXIMITY SENSOR"}, seller) == {"code": "E2B-S08KN04-WP-C1", "name": "PROXIMITY SENSOR"}
    assert stock_identity({"code": "E2B-S08KN04-WP-C1", "name": ""}, seller)["name"] == "2M OMI"
    assert stock_identity({"code": "X-100", "name": "CIRCUIT BREAKER"}, {"productCode": "X-100", "description": ""})["name"] == "CIRCUIT BREAKER"
    assert stock_identity({"code": "X-100", "name": "Not for retail sale"}, {"productCode": "X-100", "description": ""})["name"] == ""
    assert stock_key("E2B-SOBKNO4-WP-C1", "") == stock_key("E2B-S08KN04-WP-C1", "PROXIMITY SENSOR")
    assert stock_key("E2B-S08KN04-WP-C1", "") != stock_key("E2B-S08KN05-WP-C1", "")
    assert stock_key("", "  Current   transformer ") == "name:CURRENT TRANSFORMER"
    assert stock_key("", "") == ""
    assert codes_of("E2B-S08KN04-WP-C1", "E2B 2076A", "E2B-S08KN04-WP-C1 2M OMI") == ["E28508KN04WPC1", "E282076A"]
    assert codes_of("", "", "TRIANGLE 2HOLE") == []
    assert invoice_spelling(seller, "E2B-SOBKNO4-WP-C1") == "E2B-S08KN04-WP-C1"
    assert invoice_spelling(seller, "E2B-S08KN04-WP-C1") is None
    assert invoice_spelling(seller, "E2B-S08KN05-WP-C1") is None
    assert invoice_spelling({"productCode": "NX-ID5442", "description": ""}, "NX-1D5442") == "NX-ID5442"


def _line(id, code, ordered, received=0, description=""):
    return {"id": id, "productCode": code, "description": description, "balance": balance_of(ordered, received)}


def test_one_product_on_several_lines():
    groups = group_lines([_line("a", "SA-TB2", 10), _line("b", "sa tb2", 8, 3), _line("c", "B2PB-B1D", 20), _line("d", "", 1), _line("e", "", 1)])
    assert [[g["id"], len(g["lines"]), g["balance"]["ordered"], g["balance"]["pending"]] for g in groups] == [
        ["a", 2, 18, 15], ["c", 1, 20, 20], ["d", 1, 1, 1], ["e", 1, 1, 1]]
    lines = [{"id": "a", "pending": 10}, {"id": "b", "pending": 8}, {"id": "c", "pending": 10}]
    assert allocate(20, lines) == [{"id": "a", "qty": 10}, {"id": "b", "qty": 8}, {"id": "c", "qty": 2}]
    assert allocate(35, lines) == [{"id": "a", "qty": 10}, {"id": "b", "qty": 8}, {"id": "c", "qty": 17}]
    assert allocate(5, [{"id": "a", "pending": 0}, {"id": "b", "pending": 0}]) == [{"id": "b", "qty": 5}]
    balances = reconcile([{"id": "a", "orderedQty": 10}, {"id": "b", "orderedQty": 10}], [
        {"invoiceLineId": "a", "status": "confirmed", "total": 14, "allocations": [{"invoiceLineId": "a", "qty": 10}, {"invoiceLineId": "b", "qty": 4}]},
        {"invoiceLineId": "b", "status": "confirmed", "total": 2},
    ])
    assert [balances["a"]["received"], balances["b"]["received"]] == [10, 6]


def test_suppliers():
    names = ["Autonics Automation India Pvt. Ltd.", "AUTONICS AUTOMATION INDIA PRIVATE LIMITED", "Autonics Automat ion India Pvt. Ltd.", "Autonics Automation India Pvt Ltd,"]
    assert {supplier_key(n) for n in names} == {"autonicsautomationindia"}
    assert supplier_key("Acme Switchgear LLP") != supplier_key("Acme Controls LLP")
    assert supplier_key("Ltd") == "ltd"
    assert supplier_key("") == "unknown"
    assert monogram("Autonics Automation India Pvt. Ltd.") == "AA"
    assert monogram("AVINYA ENGINEERS Pvt. Ltd.") == "AE"
    assert monogram("Keyence") == "KE"
    assert website_domain("https://www.autonics.com/in/") == "autonics.com"
    assert website_domain("avinyaengineers.com") == "avinyaengineers.com"
    assert website_domain("WWW.Example.co.in") == "example.co.in"
    for bad in ["", "not a site", "localhost", "http://192.168.1.4", "javascript:alert(1)", "a.b"]:
        assert website_domain(bad) is None, bad


def test_matching_a_label_to_an_invoice_line():
    lines = [
        {"id": "a", "productCode": "E2B 2076A", "description": "E2B-S08KN04-WP-C1 2M OMI PROXIMITY SENSOR"},
        {"id": "b", "productCode": "NX-PF0630", "description": "POWER SUPPLY UNIT FOR NX SERIES"},
    ]
    text = "E2B 2076A\nTiption : E2B-S0BKNOJ-WP-C1 2M oMI\nthe product : PROXIMITY SENSOR"
    assert line_for_label(lines, "E2B-S0BKNOJ-WP-C1", text) == "a"
    assert line_for_label(lines, "NX-PF0630", "") == "b"
    assert line_for_label(lines, "", "nothing useful 12") is None
    assert line_for_label(lines, "", "E2B 2076A NX-PF0630") is None
    line = {"productCode": "3G3M3231H", "description": "3G3MX2-A4007-V2"}
    assert compare_line(line, "3G3MX2-A4007-V2") == "exact"
    assert compare_line(line, "3G3M3231H") == "exact"
    assert compare_line(line, "3G3MX2-A4040-V2") == "different"
    assert compare_line({"productCode": "E2B 2076A", "description": "E2B-S08KN04-WP-C1 2M OMI"}, "E2B-S08KN04-WP-C1 2M") == "exact"
