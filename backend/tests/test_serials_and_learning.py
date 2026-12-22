"""
A layout like the Procon invoice, as a phone photo reads it: names, numbers and serials made up.
The product row has its description, the model number on the next line, then one serial per unit.
"""

from backend.rules.invoice_parser import parse_invoice, serial_tokens, tidy_serials
from backend.rules.learned import known_code, known_number, known_supplier, shape_of

PHOTO = """TAX INVOICE
(EXTRA COPY)       e-Invoice
Register Office:
Invoice N    e-Way Bill No. Dated
F/2, 1st Ff oor Me Jgies Pvt. Ltd              ,                QRSL-TI234126-27 612200000001 17-Dec-26
Memnagar  Ahmedabad    Delivery Note         IMMEDIATE
Dispatch From:-                                              SAMPLE 1001     17-Dec-26
Acme Panels Pvt. Ltd                                        Dispatch Doc No       Delivery
PAID BY CARRIER
Buyer (Bill to)
Sample Traders
State Name: Gujarat, Code : 24
Description of Goods      HSN/SAC| GST | Quantity    Rate [per Amount
1 Touch Panel Ethernet,DC                            85389000 18 % 5.00 Nos.| 11,000.00 Nos     55,000.00
PQXET6400WAD
QX26204754500669 QX 2620454500661
QX2620454500683 QX 2620454500406
QX 2620454500604
Freight Charges on Sales    200.00
SGST 4,968.00
"""

SERIALS = ["QX2620454500669", "QX2620454500661", "QX2620454500683", "QX2620454500406", "QX2620454500604"]


def test_supplier_is_the_name_under_the_sellers_own_label_not_an_address_or_shipping_box():
    found = parse_invoice({"full": PHOTO, "heading": "F/2, 1st Ff oor Me Jgies Pvt. Ltd\nPAID BY CARRIER"})
    assert found["supplier"] == "Acme Panels Pvt. Ltd."


def test_invoice_number_comes_from_its_own_column_not_the_address_beside_it():
    assert parse_invoice({"full": PHOTO})["invoiceNumber"] == "QRSL-TI234126-27"


def test_one_product_with_its_model_number_below_and_a_serial_per_unit():
    lines = parse_invoice({"full": PHOTO})["lines"]
    assert len(lines) == 1
    assert lines[0]["productCode"] == "PQXET6400WAD"
    assert lines[0]["description"] == "Touch Panel Ethernet,DC"
    assert lines[0]["orderedQty"] == 5
    # One serial OCR read with an extra digit is repaired to the shape the others share.
    assert lines[0]["serials"] == SERIALS


def test_a_quantity_split_over_two_lines_comes_from_rate_and_amount():
    split = PHOTO.replace("18 % 5.00 Nos.|", "18 % | 00 Nos.|")
    assert parse_invoice({"full": split})["lines"][0]["orderedQty"] == 5


def test_serial_reading():
    assert serial_tokens("QX 2620454500661 QX2620454500683") == ["QX2620454500661", "QX2620454500683"]
    assert serial_tokens("E2B-S08KN04 PFXET6400WAD 85389000") == []  # model numbers and HSN codes aren't serials
    assert tidy_serials(["QX26204549", *SERIALS[1:]]) == SERIALS[1:]  # cut short: left out


HISTORY = ["Acme Panels Pvt. Ltd.", "Omron Automation Pvt. Ltd."]


def test_a_supplier_confirmed_before_is_recognised_by_its_words():
    assert known_supplier("PAID BY CARRIER", "… Acme Panels Pvt Ltd …", HISTORY) == "Acme Panels Pvt. Ltd."
    assert known_supplier("Acme Panel Pvt Ltd", "", HISTORY) == "Acme Panels Pvt. Ltd."
    assert known_supplier("New Supplier Ltd.", "New Supplier Ltd.", HISTORY) == "New Supplier Ltd."


def test_invoice_numbers_take_the_shape_the_supplier_always_uses():
    examples = ["QRSL-T1201/26-27", "QRSL-T1188/26-27"]
    assert shape_of(examples[0]) == "AAAA-A9999/99-99"
    assert known_number("QRSL-TI234126-27", [], examples) == "QRSL-T1234/26-27"
    assert known_number("F/2", ["612200000001", "QRSLT1234/26-27", "QRSL-TI234126-27"], examples) == "QRSL-T1234/26-27"
    assert known_number("QRSL-T1234/26-27", [], examples) == "QRSL-T1234/26-27"
    # A token of the same shape with other fixed letters is another document's number.
    assert known_number("", ["ABCD-T1234/26-27"], examples) == ""
    # Plain numbers aren't distinctive enough to pick from the page.
    assert known_number("", ["612200000001"], ["260000123"]) == ""


def test_product_codes_sent_before_correct_one_misread_character():
    assert known_code("PQXETO400WAD", ["PQXET6400WAD"]) == "PQXET6400WAD"
    assert known_code("PQXET6400WAD", ["PQXET6400WAD"]) == "PQXET6400WAD"
    assert known_code("E2B 2076A", ["E2B 2077A"]) == "E2B 2076A"  # too short to tell
    assert known_code("PQXET6400WAE", ["PQXET6400WAD", "PQXET6400WAC"]) == "PQXET6400WAE"  # two candidates: unsure
