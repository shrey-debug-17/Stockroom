"""
Which number in a row is the quantity. Prices, lengths and pack sizes stand beside it, and quantity
x price gives the amount either way round. All names and values here are made up.
"""

import json

import pytest

from backend.rules.invoice_parser import find_invoice_number, parse_invoice, read_columns, to_lines

PRICE_FIRST = "Sr. No. Description Sales tax U.P. (net) Qty Total (excl.)"
USUAL = "Sr Description HSN Qty Rate Amount"
TALLY = "Sl Description of Goods HSN/SAC Quantity Rate per Amount"
UNREADABLE = "Descripton b1urred hsn amount"

PAGE = f"""Invoice IN2612-0099
ORIGINAL FOR RECIPIENT
EXAMPLE
Invoice date : 17/12/2026
Customer Code : CU2611-00077
From To
EXAMPLE ROBOTICS LLP Sample Traders
Ground floor, H.NO: 12 408-409, Example Park, Sample
GSTIN: 06ABCDE1234F1Z5
Customer PO Number :
SO/2026-2027/123
Amount in Indian rupees currency
{PRICE_FIRST}
1 AB-ECT301 - Example Ethercat Coupler 18% 3,125.00 240 750,000.00
(HSN: 85389000)
2 AB-ECT302 - Example Ethercat Coupler 18% 4,480.00 75 336,000.00
(HSN: 85389000)
Payment Terms: On delivery Total (excl. tax) 1,086,000.00
Total IGST 18% (I-18) 195,480.00
Total (inc. tax) 1,281,480.00
Account owner name: EXAMPLE ROBOTICS LLP"""


def rows(text: str) -> list[tuple[str, float | None]]:
    return [(l["productCode"], l["orderedQty"]) for l in parse_invoice({"full": text})["lines"]]


def quantity(headings: str, row: str) -> float | None:
    found = rows(f"Example Traders Pvt. Ltd.\nInvoice No. EX/1\n{headings}\n{row}\nTotal")
    assert len(found) == 1, found
    return found[0][1]


def test_an_invoice_with_the_price_before_the_quantity():
    found = parse_invoice({"full": PAGE, "heading": "Invoice IN2612-0099\nEXAMPLE"})
    assert [(l["productCode"], l["orderedQty"], l["description"]) for l in found["lines"]] == [
        ("AB-ECT301", 240, "Example Ethercat Coupler"),
        ("AB-ECT302", 75, "Example Ethercat Coupler"),
    ]
    # Not the customer's order number, and the company's full name rather than its logo.
    assert (found["invoiceNumber"], found["supplier"], found["invoiceDate"]) == ("IN2612-0099", "EXAMPLE ROBOTICS LLP", "2026-12-17")


@pytest.mark.parametrize(
    ("headings", "row", "right"),
    [
        # The price first
        (PRICE_FIRST, "1 AB-100X - Coupler 18% 3,125.00 1 3,125.00", 1),
        (PRICE_FIRST, "2 AB-100X - Coupler 18% 500.00 2 1,000.00", 2),
        (PRICE_FIRST, "1 AB-100X - Coupler 18% 3,125.00 240.00 750,000.00", 240),
        (PRICE_FIRST, "1 AB-100X - Ferrule 18% 0.85 5000 4,250.00", 5000),
        ("# Item HSN/SAC Rate / Item Qty Taxable Value Tax Amount Amount", "1 AB-100X Sensor 85365090 1,250.00 5 6,250.00 1,125.00 7,375.00", 5),
        ("Sl. Description Unit Price Qty Net Amount Tax Rate Tax Type Tax Amount Total", "1 AB-100X Sensor Rs.1,250.00 5 Rs.6,250.00 18% IGST Rs.1,125.00 Rs.7,375.00", 5),
        ("Sr. No. Description Sales tax U.P. (net) Qty Disc. Total (excl.)", "1 AB-100X - Coupler 18% 1,250.00 5 10% 5,625.00", 5),
        ("No. Item Description Price Qty GST Total", "1 AB-100X Sensor 1,250.00 5 18% 7,375.00", 5),
        # The quantity first, as most print it
        (USUAL, "3 AB-100X Coupler 85389000 1 3,125.00 3,125.00", 1),
        (USUAL, "1 AB-100X Coupler 85389000 240.00 3,125.00 750,000.00", 240),
        (USUAL, "1 AB-100X Ferrule 85369090 5000 0.85 4,250.00", 5000),
        (USUAL, "1 AB-100X Coupler 85389000 12.00 450 5400", 12),
        ("Sr Description HSN Qty Rate Disc% Amount", "1 AB-100X Coupler 85389000 12 450.00 10.00 4,860.00", 12),
        ("Sr Description HSN Qty Rate Taxable CGST SGST Total", "1 AB-100X Coupler 85389000 5 100.00 500.00 9% 45.00 9% 45.00 590.00", 5),
        ("Sl Description HSN/SAC GST Rate Quantity Rate per Amount", "1 AB-100X Coupler 85389000 18% 7 100.00 700.00", 7),
        # Headings nobody could read: a price is written like money, a quantity like a count
        (UNREADABLE, "1 AB-100X - Coupler 18% 3,125.00 240 750,000.00", 240),
        (UNREADABLE, "1 AB-100X Coupler 85389000 240 3,125.00 750,000.00", 240),
        (UNREADABLE, "1 AB-100X Coupler 1,250.00 1.00 1,250.00", 1),
    ],
)
def test_the_price_is_never_taken_for_the_quantity(headings, row, right):
    assert quantity(headings, row) == right


@pytest.mark.parametrize(
    ("headings", "row", "right"),
    [
        (TALLY, "1 AB-100X Sensor Cable 5 Mtr 85444299 10 Nos 450.00 Nos 4,500.00", 10),
        (USUAL, "1 AB-100X Sensor Cable 5 Mtr 85444299 10 450.00 4,500.00", 10),
        (PRICE_FIRST, "1 AB-100X - Sensor Cable 2 Mtr 18% 450.00 10 4,500.00", 10),
        (USUAL, "1 AB-100X Terminal pack of 50 pcs 85369090 3 500.00 1,500.00", 3),
        # Sold by the metre, the length is the quantity.
        (TALLY, "1 AB-100X Flexible Cable 85444299 100 Mtr 12.50 Mtr 1,250.00", 100),
    ],
)
def test_a_length_or_pack_size_in_the_description_is_not_the_quantity(headings, row, right):
    assert quantity(headings, row) == right


@pytest.mark.parametrize(
    ("headings", "row", "right"),
    [
        (PRICE_FIRST, "1 AB-100X - Coupler 18% 3,125.00 240 750,0Q0.00", 240),
        (PRICE_FIRST, "1 AB-100X - Coupler 18% 3,12S.00 240 750,000.00", 240),
        # The quantity itself is unreadable: left for a person, never filled with the price.
        (PRICE_FIRST, "1 AB-100X - Coupler 18% 3,125.00 24O 750,000.00", None),
        # "S Nos": the only number left with a unit is the rate, so the amount says how many.
        (TALLY, "1 AB-100X Sensor 85365090 S Nos 1,250.00 Nos 6,250.00", 5),
        (TALLY, "1 AB-100X Junction Box 85365090 5.00 Nos 1OO.00 Nos 500.00", 5),
        (TALLY, "1 AB-100X Sensor Cable 5 Mtr 10 Nos 45O.00 Nos 4,500.00", 10),
        (USUAL, "1 AB-100X Coupler 85389000 1,2S0.00 6,250.00", None),
    ],
)
def test_rows_a_photo_misread_in_part(headings, row, right):
    assert quantity(headings, row) == right


def test_the_headings_seen_in_one_reading_count_for_the_other():
    """The close-up of the rows often misses the headings, and prices without decimals look like counts."""
    row = "1 AB-100X Coupler 85389000 450 12 5400"
    text = {"full": "Example Traders Pvt. Ltd.\nSr Particulars HSN Rate Qty Amount\n1 blurred", "items": row}
    assert [(l["productCode"], l["orderedQty"]) for l in parse_invoice(text)["lines"]] == [("AB-100X", 12)]


def test_which_side_of_the_price_the_quantity_stands():
    assert read_columns([PRICE_FIRST])[:2] == (False, True)
    assert read_columns([USUAL])[:2] == (True, False)
    assert read_columns(["Sl Description HSN/SAC GST Rate Quantity Rate per Amount"])[:2] == (True, False)
    assert read_columns(["nothing here", UNREADABLE])[:2] == (True, True)
    # Terms under the table don't count once the table's own headings are read.
    assert read_columns([USUAL, "Disputes on rate or quantity within 7 days"])[:2] == (True, False)


def test_a_row_that_names_its_tax_is_still_a_product():
    page = "Example Systems Pvt. Ltd.\nDescription Quantity Unit Price Taxes Amount\n[AB-100X] Sensor 5.00 1,250.00 IGST 18% 6,250.00\n[EF-7750] Supply 2.00 100.00 GST 18% 200.00\nIGST 18% 1,161.00\nTotal 7,611.00"
    assert rows(page) == [("AB-100X", 5), ("EF-7750", 2)]
    # The summary of taxes under a table still ends it.
    assert rows(f"Example Traders\n{USUAL}\n1 AB-100X Coupler 85389000 5 100.00 500.00\nOutput IGST 18% 90.00\nZZ-900 1 5.00 5.00") == [("AB-100X", 5)]


@pytest.mark.parametrize(
    ("text", "right"),
    [
        ("Invoice IN2612-0099", "IN2612-0099"),
        ("Invoice IN261 2-0099", "IN2612-0099"),
        ("TAX INVOICE\nInvoice INV/26-27/045", "INV/26-27/045"),
        ("Invoice 1045", "1045"),
        ("Invoice IN2612-0099\nCustomer PO Number :\nSO/2026-2027/123", "IN2612-0099"),
        ("Invoice No. X-55/26-27\nInvoice IN2612-0099", "X-55/26-27"),
        ("Invoice 2026", ""),
        ("Invoice 2026-27", ""),
        ("Invoice 17/12/2026", ""),
        ("Invoice 2 of 3", ""),
        ("Invoice total 4,500.00", ""),
        ("Proforma Invoice PI-2045", ""),
        ("Tax Invoice 27ABCDE1234F1Z5", ""),
    ],
)
def test_a_number_printed_straight_after_the_title(text, right):
    assert find_invoice_number([to_lines(text)]) == right


def test_answers_are_plain_numbers():
    json.dumps(parse_invoice({"full": PAGE}), allow_nan=False)
