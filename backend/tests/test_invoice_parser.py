"""Text-only regression data. The tax IDs, addresses and buyer are made up, and the original invoice image is not part of the project."""

import pytest

from backend.rules.invoice_parser import parse_invoice

CLEAN = """
TAX INVOICE (ORIGINAL FOR RECIPIENT)
Autonics Automation India Pvt. Ltd.
Plot No. 12, Example Industrial Area
Pune 411001
GSTIN/UIN: 27ABCDE1234F1Z5
CIN: U12345MH2010PTC123456
PAN: ABCDE1234F
Invoice No. AUTO/26-27/3316 Dated 14-12-2026
Buyer (Bill to)
Sample Panels Private Limited
GSTIN/UIN: 24PQRSX6789K1Z2
Sl Description of Goods HSN/SAC Quantity Rate per Amount
1 B2PB-B1D 85365090 20 Units 450.00 Units 9,000.00
IGST 1,620.00
Total 20 Units 10,620.00
for Autonics Automation India Pvt. Ltd.
Authorised Signatory
"""

NOISY = """
TAX INVOICE
| Autonics Aut
omation India Pvt. Ltd, Invoice No. e-Way Bill No. Dated
Plot No. 12, Example Industrial Area ~~ .
Pune - 411001 | Delivery Note Mode/Terms of Payment
GSTIN/UIN: 27ABCDE1234F1Z5
State Name : Maharashtra, Code : 27
CIN: U12345MH2010PTC123456
AUTO/26-27 /3316 14-12-2026
Reference No. & Date. Other References
Buyer's Order No. Dated
PO-7781 02-12-2026
Buyer (Bill to)
Sample Panels Private Limited
Sl Description of Goods HSN/SAC Quantity Rate per Amount
1 B2PB-B1D 85365090 20 Units 450.00 Units 9,000.00
PUSH BUTTON
Total 20 Units
"""

EXPECTED_LINE = {"productCode": "B2PB-B1D", "orderedQty": 20, "unit": "units"}


def matches(actual: dict, expected: dict) -> bool:
    return all(actual.get(k) == v for k, v in expected.items())


def supplier(full: str) -> str:
    return parse_invoice({"full": full})["supplier"]


def number(full: str) -> str:
    return parse_invoice({"full": full})["invoiceNumber"]


def lines(full: str) -> list:
    return parse_invoice({"full": full})["lines"]


class TestInvoiceRegression:
    @pytest.mark.parametrize("full", [CLEAN, NOISY], ids=["clean text", "noisy photo text"])
    def test_reads_every_field(self, full):
        result = parse_invoice({"full": full})
        assert result["supplier"] == "Autonics Automation India Pvt. Ltd."
        assert result["invoiceNumber"] == "AUTO/26-27/3316"
        assert result["invoiceDate"] == "2026-12-14"
        assert len(result["lines"]) == 1 and matches(result["lines"][0], EXPECTED_LINE)

    def test_combines_focused_passes_when_the_full_page_lost_the_header_and_the_row(self):
        result = parse_invoice({
            "full": "TAX INVOICE\nomation India Pvt. Ltd,\nGSTIN/UIN: 27ABCDE1234F1Z5\nTotal 20 Units",
            "header": "Autonics Aut\nomation India Pvt. Ltd,\nlnvoice N0.\n~ _ |\nAUTO/26-27/3316\n14-12-2026",
            "items": "1 82PB-B1D 85365090 20 Units 450.00 Units 9,000.00",
            "codes": "B2PB-B1D\nB2PB-B1D",
        })
        assert result["supplier"] == "Autonics Automation India Pvt. Ltd."
        assert result["invoiceNumber"] == "AUTO/26-27/3316"
        assert result["invoiceDate"] == "2026-12-14"
        assert len(result["lines"]) == 1 and matches(result["lines"][0], EXPECTED_LINE)


class TestSupplier:
    def test_rebuilds_a_name_split_inside_a_word(self):
        assert supplier("Autonics Aut\nomation India Pvt. Ltd,\nGSTIN: 27ABCDE1234F1Z5") == "Autonics Automation India Pvt. Ltd."

    def test_rebuilds_a_name_split_between_words(self):
        assert supplier("Autonics Automation\nIndia Pvt. Ltd.\nPune 411001") == "Autonics Automation India Pvt. Ltd."
        assert supplier("Autonics Automation India\nPvt. Ltd.\nPune 411001") == "Autonics Automation India Pvt. Ltd."

    def test_does_not_pull_in_the_title_address_or_tax_lines(self):
        assert supplier("TAX INVOICE\nOriginal for Recipient\nAcme Switchgear Pvt Ltd\nPlot 4, MIDC Road\nCIN: U12345MH2010PTC123456") == "Acme Switchgear Pvt. Ltd."
        found = supplier("Plot 9, Example Road\nIndia Pvt. Ltd.").lower()
        assert "plot" not in found and "road" not in found
        assert supplier("GSTIN: 27ABCDE1234F1Z5\nAcme Switchgear Private Limited") == "Acme Switchgear Private Limited"

    def test_picks_the_seller_not_the_buyer(self):
        assert supplier("Bill To:\nSample Panels Private Limited\nInvoice No: 12\nfor Acme Switchgear LLP\nAuthorised Signatory") == "Acme Switchgear LLP"

    def test_reads_a_labelled_supplier_that_is_not_a_company(self):
        assert supplier("Supplier: Shah Hardware Stores\nInvoice No: SH-101") == "Shah Hardware Stores"


class TestInvoiceNumber:
    def test_never_returns_a_tax_id_date_or_other_reference(self):
        assert number("Invoice No.\nGSTIN: 27ABCDE1234F1Z5\nCIN: U12345MH2010PTC123456\nPAN: ABCDE1234F\n14-12-2026") == ""
        assert number("Invoice No.\n27ABCDE1234F1Z5\nU12345MH2010PTC123456\nABCDE1234F") == ""
        assert number("Buyer's Order No. PO/26-27/99\nInvoice No. INV-2044") == "INV-2044"
        assert number("e-Way Bill No. 271234567890\nInvoice No. 4471") == "4471"

    def test_looks_past_noise_to_a_value_further_down(self):
        assert number("Invoice No.\n~ = . |\nPlot 12 Example Road\nPune 411001\nPhone: 02012345678\nAUTO/26-27/3316") == "AUTO/26-27/3316"

    def test_checks_later_invoice_labels_when_the_first_has_no_value(self):
        assert number("Invoice No. Dated\nDelivery Note\nSl Description Qty Rate\nInvoice Number: GST-118") == "GST-118"


class TestOrderLines:
    def test_reads_several_rows_and_leaves_hsn_rate_and_amount_out(self):
        assert lines("""Sl Description HSN Qty Rate Amount
1 PR12-4DN Proximity Sensor 85365090 5 Nos 900.00 4,500.00
2 TCN4S-24R Temperature Controller 90321010 1,200 Pcs 10.00 12,000.00
Total 1,205""") == [
            {"productCode": "PR12-4DN", "description": "Proximity Sensor", "orderedQty": 5, "unit": "units"},
            {"productCode": "TCN4S-24R", "description": "Temperature Controller", "orderedQty": 1200, "unit": "units"},
        ]

    def test_works_the_quantity_out_from_rate_and_amount(self):
        assert lines("Description HSN Qty Rate Amount\n1 PR12-4DN 85365090 5 900.00 4,500.00")[0]["orderedQty"] == 5

    def test_picks_up_a_quantity_ocr_put_on_the_next_line(self):
        assert matches(lines("Description HSN Qty Rate Amount\n1 B2PB-B1D 85365090\n20 Units 450.00 9,000.00\nTotal")[0], EXPECTED_LINE)

    def test_leaves_an_unreadable_quantity_empty(self):
        assert matches(lines("Description HSN Qty Rate Amount\n1 B2PB-B1D 85365090 ?? 45O.0O\nTotal")[0], {"productCode": "B2PB-B1D", "orderedQty": None})

    def test_keeps_two_products_apart_when_codes_differ_by_a_look_alike(self):
        found = lines("Description HSN Qty Rate Amount\n1 X8-100 4 Nos 1.00 4.00\n2 XB-100 6 Nos 1.00 6.00\nTotal")
        assert [[l["productCode"], l["orderedQty"]] for l in found] == [["X8-100", 4], ["XB-100", 6]]

    def test_returns_nothing_for_unreadable_text(self):
        assert parse_invoice({"full": "~~ .. |"}) == {"supplier": "", "invoiceNumber": "", "invoiceDate": None, "lines": [], "total": None}


class TestChargesAmongRows:
    def test_skips_each_kind_of_charge_line(self):
        text = "\n".join([
            "Sl Description HSN Quantity Rate Amount",
            "1 B2PB-B1D Proximity sensor 85365090 20 Nos 450.00 9,000.00",
            "2 Freight charges 996511 1 Nos 800.00 800.00",
            "3 Delivery Charges 1 Nos 300.00 300.00",
            "4 P&F 1 Nos 200.00 200.00",
            "5 Frt. 1 Nos 100.00 100.00",
            "6 CSTC-E80LN Counter 85437099 5 Nos 1,200.00 6,000.00",
            "Total 30 Nos",
        ])
        assert [[l["productCode"], l["orderedQty"]] for l in lines(text)] == [["B2PB-B1D", 20], ["CSTC-E80LN", 5]]

    def test_keeps_product_codes_that_only_start_like_a_reference_word(self):
        text = "Description HSN Quantity Rate Amount\n1 LOT-5A Lamp holder 85365090 10 Nos 45.00 450.00\nTotal"
        assert matches(lines(text)[0], {"productCode": "LOT-5A", "orderedQty": 10})
