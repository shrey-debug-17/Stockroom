"""
Product rows as a phone photo gives them. A photo is read three times over (the whole page, the
rows, and once more for nothing but codes), and each reading slips in its own way. Every value
here is made up.
"""

import pytest

from backend.rules.invoice_parser import _add_rows_missed, _apart, is_product_code, parse_invoice
from backend.rules.supplier_rules import omron_code

OMRON = "OMRON AUTOMATION PVT. LTD.\nTAX INVOICE Invoice No TI-80000001 Date: 12-Dec-2026\n"
HEAD = "Sr. Item Code HSN / Qty Rate Taxable IGST\n"


def rows(text: dict) -> list[tuple]:
    return [(l["productCode"], l["orderedQty"]) for l in parse_invoice(text)["lines"]]


def omron(*lines: str, items: tuple = (), codes: tuple = ()) -> list[tuple]:
    return rows({"full": OMRON + HEAD + "\n".join(lines), "items": HEAD + "\n".join(items) if items else "", "codes": "\n".join(codes)})


@pytest.mark.parametrize(
    "line",
    [
        "1 3G3M1111H 85044010 7.000 9200.00 64400.00 18.00% 0.00%",
        "1[3G3M1111H 85044010 7.000 9200.00 64400.00) 18.00%",
        "1|3G3M1111H 85044010 7.000 9200.00 64400.00 18.00%",
        "1/3G3M1111H 85044010 7.000 9200.00 64400.00 18.00%",
        "i   1 3G3M1111H   85044010   7.000   9200.00   64400.00   18.00%   3",
        "; 1 3G3M1111H i [85044010 7.000 9200.00 64400.00 18.00%",
        "1 3G3M1111H CUT 85044010 | 7000 9200 00 64400.00 18.00%",  # the point of 7.000 was lost
        "1 3G3M1111H 85044010 9200.00 64400.00 18.00% 0.00%",  # no quantity: the amount over the rate
        "3G3M1111H 85044010 7.000 9200.00 64400.00 18.00%",  # no row number
    ],
)
def test_an_omron_row_however_the_photo_gives_it(line):
    assert omron(line) == [("3G3M1111H", 7)]


def test_a_quantity_is_left_empty_rather_than_guessed():
    # Only one number before the taxes, and it could be the rate or the quantity.
    assert omron("1 3G3M1111H 85044010 414000 12420.00 18.00%", "2 3G3M2222H 85044010 2.000 10.00 20.00 18.00%") == [("3G3M1111H", None), ("3G3M2222H", 2)]


def test_an_omron_code_ends_in_a_letter():
    assert omron_code("E3X 10078") == "E3X 1007B"
    assert omron_code("NX0100400") == "NX010040D"
    assert omron_code("E28 1O76A") == "E2B 1076A"
    assert omron_code("NX-ID5442") == "NX-ID5442"  # a maker's model, not an item code
    assert omron("7 E28 10766 90318000 104.000 425.00 44200.00 18.00%", "E28-S08KN04-WP-C1 2M OMI- PC 44200.00") == [("E2B 1076G", 104)]


def test_omron_codes_that_lost_a_character():
    model = "E2B-S08KN04-WP-C1 2M OMI- PC 44200.00"
    for code in ("E2B 1076A", "E28 1076A", "E2B1076A", "E281076A", "28 1076A", "2B 1076A"):
        assert omron(f"7 {code} 90318000 104.000 425.00 44200.00 18.00%", model) == [("E2B 1076A", 104)], code
    assert omron("1 363M1111H 85044010 1.000 10.00 10.00 18.00%") == [("3G3M1111H", 1)]
    assert omron("10 3G3M1111H 85044010 1.000 10.00 10.00 18.00%") == [("3G3M1111H", 1)]


def test_a_serial_number_is_not_the_product():
    head = "Acme Controls Pvt. Ltd.\nDescription of Goods HSN Quantity Rate Amount\n1 Proface HMI Panel DC 85389000 5.00 Nos. 11,000.00 55,000.00\n"
    serials = "HL2620000000683\nHL2620000000406\nHL2620000000604\nHL2620000000669\nHL2620000000661"
    seen = parse_invoice({"full": head + serials, "codes": "PFXET6400WAD\n" + serials})["lines"]
    assert [(l["productCode"], l["orderedQty"], len(l["serials"])) for l in seen] == [("PFXET6400WAD", 5, 5)]
    glued = parse_invoice({"full": head + "PFX | HL2620000000683\n" + serials.split("\n", 1)[1]})["lines"]
    assert [(l["productCode"], len(l["serials"])) for l in glued] == [("", 5)]


def test_a_supplier_whose_first_word_was_cut_off():
    page = "I Technologies Pvt. Ltd.\nF/2, 1st Floor\nDispatch From:\nProcon Technologies Pvt. Ltd.\nTAX INVOICE"
    assert parse_invoice({"full": page, "heading": "I Technologies Pvt. Ltd."})["supplier"] == "Procon Technologies Pvt. Ltd."
    # Nothing better on the page: what there is still shows, for a person to complete.
    assert parse_invoice({"full": "I Technologies Pvt. Ltd.\nTAX INVOICE"})["supplier"] == "I Technologies Pvt. Ltd."


def test_slip_and_order_numbers_are_never_products():
    for text in ("Acme Controls Pvt. Ltd.\n", OMRON):
        page = text + HEAD + "1 ABC-1234 85044010 2 Nos 10.00 20.00\nSipNo-612000001\nSWNO-G1200002\n SI9NO\nPick Shp No.- 81000000\nShp No - 612000003\n2 DEF-5678 85044010 3 Nos 10.00 30.00"
        assert [c for c, _ in rows({"full": page})] == ["ABC-1234", "DEF-5678"]
    assert not is_product_code("LL/2026-27/100")
    assert not is_product_code("AUTO/26-27/3316")
    assert not is_product_code("1.00N")
    assert is_product_code("PSQ-C1C-RC1/8") and is_product_code("XT-24-26A")


def test_the_reading_made_for_codes_settles_a_garbled_one():
    dics = "Digital Instruments & Control Systems\nInvoice No. Dated\n260000001 16/12/2026\nItem Code HSN GST % Quantity Rate Amount\n"
    full = dics + "1 | sovkGasona   85044029   1.00 N   11,20000 N   11,200.00\nPower Supply, 480W, 24VDC, 20A   18.00\nPackaging and Forwarding Charges 0.00"
    codes = "HSN\nGST\n1\nS8VK-G11024\n85044029\n18.00\n1.00 NS\nP SY 480W 24VDC 20A"
    assert rows({"full": full, "codes": codes}) == [("S8VK-G11024", 1)]
    assert rows({"full": full, "items": full.split("Amount\n")[1].replace("sovkGasona", "s8Vk-Ga1024"), "codes": codes}) == [("S8VK-G11024", 1)]
    # Without that reading the row still stands, for a person to fill in its code.
    assert rows({"full": full}) == [("", 1)]


def test_two_readings_that_agree_are_not_overruled():
    page = "Glorious Electronics\nInvoice No : GE/26-27/001111\nSR NO Item & Description HSN/SAC Brand Qty Rate Amount\n1 NB10W-TW01B-V1 85389000 Omron 9 18,500.00 1,66,500.00"
    assert rows({"full": page, "items": page, "codes": "NB10W-TWO01B-V1"}) == [("NB10W-TW01B-V1", 9)]
    # On one reading's word alone, the one made for codes is believed.
    acme = "Acme Controls Pvt. Ltd.\nDescription HSN Qty Rate Amount\n"
    assert rows({"full": "Acme Controls Pvt. Ltd.", "items": acme + "1 Panel PFXETO400WAD 85389000 5 Nos 10.00 50.00", "codes": "PFXET6400WAD"}) == [("PFXET6400WAD", 5)]


def test_rows_only_one_reading_saw_are_put_in_at_their_number():
    row = "{} NX01{}H 85371090 {}.000 10.00 {}.00 18.00%".format
    first = [row(1, 1111, 2, 20), row(3, 3333, 4, 40)]
    second = [row(1, 1111, 2, 20), row(2, 2222, 3, 30), row(3, 3333, 4, 40), row(4, 4444, 5, 50)]
    want = [("NX011111H", 2), ("NX012222H", 3), ("NX013333H", 4), ("NX014444H", 5)]
    assert omron(*second, items=tuple(first)) == want
    assert omron(*first, items=tuple(second)) == want
    assert omron(row(1, 1111, 2, 20), row(3, 3333, 4, 40), items=(row(2, 2222, 3, 30),)) == want[:3]


def test_a_misread_row_number_does_not_count_a_product_twice():
    seen = [{"productCode": "NX011111H", "description": "", "orderedQty": 2, "unit": "units", "row": 8}]
    again = [{"productCode": "NX01111lH", "description": "", "orderedQty": 2, "unit": "units", "row": 3}]
    assert len(_add_rows_missed(seen, again)) == 1
    other = [{"productCode": "NX019999H", "description": "", "orderedQty": 2, "unit": "units", "row": 9}]
    assert len(_add_rows_missed(seen, other)) == 2


def test_a_missing_quantity_comes_from_the_same_row_not_from_the_same_product():
    """One product often fills several rows. Its quantity was once taken from whichever came first."""
    full = ["1 3G3M1111H 85044010 1.000 10.00 10.00 18.00%", "2 3G3M1111H 85044010 414000 70.00 18.00%"]
    items = ("1 3G3M1111H 85044010 1.000 10.00 10.00 18.00%", "2 3G3M1111H 85044010 7.000 10.00 70.00 18.00%")
    assert omron(*full, items=items) == [("3G3M1111H", 1), ("3G3M1111H", 7)]
    general = "Acme Controls Pvt. Ltd.\nDescription HSN Qty Rate Amount\n"
    a, b = general + "1 ABC-1234 1 Nos\n2 ABC-1234 HMI PANEL", general + "1 ABC-1234 1 Nos\n2 ABC-1234 7 Nos"
    assert (("ABC-1234", 1) in rows({"full": a, "items": b})) and rows({"full": a, "items": b})[-1][1] != 1


def test_one_reading_saw_where_an_autonics_model_ends():
    head = "Autonics Automation India Pvt. Ltd.\nAUTO/26-27/1111 18-Dec-26\nSI No Description of Goods HSN/SAC Quantity Rate Disc Amount\n"
    full = head + "1 PSQ-C1C-RC1/812-24VDC(STS303)* 90314900 25 1,900.00 0% 47,500.00"
    items = "SI No Description of Goods HSN/SAC Quantity Rate Disc Amount\n1 PSQ-C1C-RC1/8^12-24VDC(STS303) 90314900 25 1,900.00 0% 47,500.00"
    assert rows({"full": full, "items": items}) == rows({"full": items.replace("SI No", head + "SI No", 1)}) == [("PSQ-C1C-RC1/8", 25)]


def test_two_products_a_look_alike_apart_stay_two():
    page = "Acme Controls Pvt. Ltd.\nDescription HSN Qty Rate Amount\n1 KX-10B-V1 85389000 5 Nos 10.00 50.00\n2 KX-108-V1 85389000 7 Nos 10.00 70.00"
    assert rows({"full": page, "codes": "KX-10B-V1\nKX-10B-V1"}) == [("KX-10B-V1", 5), ("KX-108-V1", 7)]


@pytest.mark.parametrize("number", ["TI-80000001", "T1-80000001", "T|-80000001"])
def test_the_date_beside_an_omron_number_however_it_is_read(number):
    text = f"OMRON AUTOMATION PVT. LTD.\nACK Dt :11-Dec-2026\nTAX INVOICE invoice No {number} pate: 12-Dec-2026\nPO No Date 785 10-Dec-2026\n{HEAD}1 3G3M1111H 85044010 1.000 10.00 10.00 18%"
    found = parse_invoice({"full": text})
    assert (found["invoiceNumber"], found["invoiceDate"]) == ("TI-80000001", "2026-12-12")


def test_an_orders_or_a_policys_date_is_not_the_invoices():
    # The heading was out of the picture: better no date than the order's.
    rows_ = f"{HEAD}1 3G3M1111H 85044010 1.000 10.00 10.00 18%\nPO No./Date.: 111/SAMPLE 10-Dec-2026"
    assert parse_invoice({"full": "OMRON AUTOMATION PVT. LTD.\n" + rows_})["invoiceDate"] is None
    page = "Procon Technologies Pvt. Ltd.\nDate:01/01/2020, Transit Pol No: D100002421\n{}\nDescription of Goods HSN Quantity Rate Amount\n1 Panel ABC-1234 85389000 5 Nos 10.00 50.00"
    found = parse_invoice({"full": page.format("Invoice No. Dated\nPTPL-T1111/26-27 17-Dec-26")})
    assert (found["invoiceNumber"], found["invoiceDate"]) == ("PTPL-T1111/26-27", "2026-12-17")
    assert parse_invoice({"full": page.format("Invoice No.")})["invoiceNumber"] == ""


@pytest.mark.parametrize(
    "line,total",
    [
        ("Total 25 56,050.00", 25),
        ("Total   1002.000   446000.00  446000.00  80280.00", 1002),
        ("  | Total | 1.00 nos | 295.00", 1),
        ("Grand Total 1.00 Nos INR 13,216.00", 1),
        ("Total 1,250 5,60,050.00", 1250),
        ("Total 47500 8550 8,550.00", None),  # the tax summary
        ("Sub Total 11,200.00", None),
        ("Total 5,000.00", None),
        ("Total Value 446000.00", None),
        ("Total 3 Boxes 900.00", None),
        ("Total In Words", None),
    ],
)
def test_the_total_an_invoice_prints(line, total):
    page = "Acme Controls Pvt. Ltd.\nDescription HSN Qty Rate Amount\n1 ABC-1234 85389000 5 Nos 10.00 50.00\n" + line
    assert parse_invoice({"full": page})["total"] == total


def test_the_total_shows_a_missing_row():
    row = "{0} NX01{0}111H 85371090 {1}.000 10.00 {2}.00 18.00%".format
    page = "\n".join([row(1, 2, 20), row(2, 3, 30), "Total 5.000 50.00 50.00"])
    found = parse_invoice({"full": OMRON + HEAD + page})
    assert found["total"] == 5 == sum(l["orderedQty"] for l in found["lines"])
    found = parse_invoice({"full": OMRON + HEAD + page.replace(row(2, 3, 30) + "\n", "")})
    assert found["total"] == 5 and sum(l["orderedQty"] for l in found["lines"]) == 2
    # Where two readings give two totals, the one that agrees with the rows is the right one.
    found = parse_invoice({"full": OMRON + HEAD + page.replace("Total 5.000", "Total 6.000"), "items": HEAD + page})
    assert found["total"] == 5


def test_the_letterhead_is_not_products():
    """A close-up of the rows that also took in the top of the page, with no column headings to start from."""
    items = "\n".join([
        "RN b38b6d41 35437e972db2b8b8258470bb0753-", "\\PTPLTIT10126-27 610000284929 17-Dec-26", "Naranpura, Ahmedabad-380013 PAID BY ROAD",
        "1 Proface HMI Panel DC 85389000 5.00 Nos. 11,000.00 55,000.00", "PFXET6400WAD HL 2620000000661", "HL262   HL262000000", "HL 2620000000683",
    ])
    assert rows({"full": "Procon Technologies Pvt. Ltd.", "items": items}) == [("PFXET6400WAD", 5)]


def test_a_zero_read_as_two_letters():
    page = "Glorious Electronics\nInvoice No : GE/26-27/001111\nSR NO Item & Description HSN/SAC Brand Qty Rate Amount\n1 {} 85389000 Omron 9 18,500.00 1,66,500.00"
    assert rows({"full": page.format("NB10W-TW01B-V1"), "items": page.format("NB10W-TWO01B-V1"), "codes": "NB10W-TWO01B-V1"}) == [("NB10W-TW01B-V1", 9)]
    assert rows({"full": page.format("NB10W-TWO01B-V1")}) == [("NB10W-TWO01B-V1", 9)]  # nothing says otherwise


def test_how_far_apart_two_codes_are():
    assert _apart("58VK648024", "58VK6A5024", 3) == 2
    assert _apart("ABC", "ABC", 1) == 0
    assert _apart("ABCDEF", "UVWXYZ", 2) == 3
    assert _apart("AB", "ABCDEFGH", 2) == 3


@pytest.mark.parametrize("line", ["TYPE NX-TC1405", "Tyee NX=-TC1405", "Tvpe NX=TC1405", "type NX-=TC1405"])
def test_a_small_label_however_its_type_is_read(line):
    from backend.rules.label_parser import parse_label

    label = f"{line}\nTEMPERATURE CONTROL UNIT\nQTY. 1 Ver 1.3\nLOT No 10Y26M\nMSIP-REM-OMR-\nNX-00062\nOMRON Corporation"
    assert parse_label(label)["productCode"] == "NX-TC1405"
    # Never the certificate, even when the type couldn't be read at all.
    assert parse_label(label.replace(line, "ge ETT TS"))["productCode"] == ""
