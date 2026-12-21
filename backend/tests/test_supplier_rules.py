"""
Each supplier's layout, as the app reads it from the PDF and as OCR reads a phone photo of the
printout. Numbers, quantities and parties are made up; only the layouts are real.
"""

from backend.rules.invoice_check import check_invoice
from backend.rules.invoice_parser import parse_invoice
from backend.rules.supplier_rules import autonics_model, omron_model, rule_for


def rows(text: str):
    return [[l["productCode"], l["description"], l["orderedQty"]] for l in parse_invoice({"full": text})["lines"]]


def head(found: dict):
    return [found["supplier"], found["invoiceNumber"], found["invoiceDate"]]


def autonics_copy(copy: str) -> str:
    return f"""Autonics Automation India Pvt. Ltd.
Plot 1, Navi Mumbai 400705
TAX INVOICE {copy}
Invoice Dated
AUTO/26-27/1234 05-12-2026
Ack. No Ack. Date
100000000000001 05-12-2026 11:00:00
Consignee Buyer(if other than Consignee)
SAMPLE TRADERS SAMPLE TRADERS
SI No Description of Goods HSN/SAC Quantity Rate Disc Amount
(Nos) (Nos) %
1 PSQ-C1C-RC1/8^12-24VDC(STS303)^ 90314900 12 1,000.00 0% 12,000.00
2 TCN4S-24R^100-240VAC 90321010 3 2,500.00 0% 7,500.00
19,500.00
INTEREST 0.00
IGST 3,510.00
Total 15 23,010.00"""


class TestAutonics:
    def test_reads_model_options_and_quantity_from_the_first_copy_only(self):
        pdf = "\n".join(autonics_copy(c) for c in ["Original for Buyer", "Duplicate for Transporter", "Triplicate for Supplier"])
        assert head(parse_invoice({"full": pdf})) == ["Autonics Automation India Pvt. Ltd.", "AUTO/26-27/1234", "2026-12-05"]
        assert rows(pdf) == [["PSQ-C1C-RC1/8", "12-24VDC(STS303)", 12], ["TCN4S-24R", "100-240VAC", 3]]

    def test_reads_a_phone_photo_with_the_caret_misread_and_garbled_figures(self):
        photo = """Autonics Automat ion India Pvt . Ltd.
TAX INVOICE Original for Buyer
Invoice Dated
AUT0/26-27/1234 05-12-2026
SINo Description of Goods HSN/SAC | Quantity Rate Disc Amaunt
1 [B2PB-B1D*24VDCACAP NO PRINTING es3t1oe0 20 322.00 0% 8,440.00
INTEREST 0.00
Total 20 7,588.00"""
        assert head(parse_invoice({"full": photo})) == ["Autonics Automation India Pvt. Ltd.", "AUTO/26-27/1234", "2026-12-05"]
        assert rows(photo) == [["B2PB-B1D", "24VDC CAP NO PRINTING", 20]]

    def test_splits_the_model_from_its_options_however_the_caret_came_out(self):
        assert autonics_model("B2PB-B1D^24VDC^CAP NO PRINTING") == {"model": "B2PB-B1D", "options": "24VDC CAP NO PRINTING"}
        assert autonics_model("B2PB-B1D~24VDC") == {"model": "B2PB-B1D", "options": "24VDC"}
        assert autonics_model("B2PB-B1D24VDCCAP") == {"model": "B2PB-B1D", "options": "24VDC CAP"}


OMRON = """Original for Recipient Page 1 of 1
OMRON AUTOMATION PVT LTD
IRN :0f0f ACK No :100000000000002 ACK Dt :07-Dec-2026 10:00:00
TAX INVOICE Invoice No TI-12345678 Date : 07-Dec-2026
E-Way Bill No. & Dt. : 100000000003 07/12/2026
Sr. Item Code HSN / Qty Rate Taxable IGST CGST SGST/UTGST GST Cess
No. Item Description SAC UOM Value Value Rate Rate Rate Rate
1 E2B 7032G 85365090 40.000 400.00 16000.00 18.00% 0.00% 0.00% 0.00%
E2B-S08KN02-MC-B1 OMS- PC 16000.00 2880.00 0.00 0.00 0.00
PO No./Date.: 101/SAMPLE/01DEC 01-Dec-2026
Pick Slip No.- 80000001
2 E2B 2076A 85365090 6.000 500.00 3000.00 18.00% 0.00% 0.00% 0.00%
E2B-S08KN04-WP-C1 2M OMI- PC 3000.00 540.00 0.00 0.00 0.00
Slip No.- 5S0000001
Total 46.000 19000.00 19000.00 3420.00 0.00 0.00 0.00"""


class TestOmron:
    def test_keeps_the_item_code_puts_the_model_under_it_and_skips_po_lines(self):
        assert head(parse_invoice({"full": OMRON})) == ["Omron Automation Pvt. Ltd.", "TI-12345678", "2026-12-07"]
        assert rows(OMRON) == [["E2B 7032G", "E2B-S08KN02-MC-B1", 40], ["E2B 2076A", "E2B-S08KN04-WP-C1 2M", 6]]

    def test_cuts_the_truncated_tail_off_the_model(self):
        assert omron_model("S8FS-G60024CD- PC 21000.00 3780.00") == "S8FS-G60024CD"
        assert omron_model("3G3MX2-A4007-V2-") == "3G3MX2-A4007-V2"


def avinya(row: str) -> str:
    return f"""Tax Invoice (ORIGINAL FOR RECIPIENT)
AVINYA ENGINEERS PVT. LTD.
Invoice No. Dated
AEPL/26-27/045 03-Dec-26
Sl Description of Goods HSN/SAC Quantity Rate per Disc. % Amount
No.
{row}
CGST@9% 9 % 22.50
Total"""


class TestAvinya:
    def test_leaves_out_rms_credits_so_emailed_copies_are_skipped(self):
        text = avinya("1 RMS credits 85413090 1.00 nos 250.00 nos 250.00\n1 Month RMS Credit")
        found = parse_invoice({"full": text})
        assert head(found) == ["Avinya Engineers Pvt. Ltd.", "AEPL/26-27/045", "2026-12-03"]
        assert found["lines"] == []
        assert found["services"] == ["RMS credits"]
        assert check_invoice(text) == {"ok": False, "reason": "It's for a service (RMS credits), with no goods to receive."}

    def test_reads_goods_rows_in_the_same_layout(self):
        assert rows(avinya("1 Proximity Sensor E2E-X5ME1 85365090 10.00 nos 900.00 nos 9,000.00")) == [["E2E-X5ME1", "Proximity Sensor", 10]]


GLORIOUS = """Glorious Electronics
GSTIN: 00AAAAA0000A0Z0 TAX INVOICE
Invoice No : GE/26-27/000123 Place Of Supply : Gujarat (24)
Invoice Date : 02/12/2026 Sales person : Sample
Due Date : 09/12/2026
P.O.# : PI/26-27/000456
SR
NO Item & Description HSN/SAC Brand Qty Rate Amount
1 NB10W-TW01B-V1 85389000 Omron 4 18,000.00 72,000.00
SKU : 012345 pcs
Sub Total 72,000.00"""


class TestGlorious:
    def test_reads_the_brand_ignores_the_sku_and_takes_the_invoice_date(self):
        assert head(parse_invoice({"full": GLORIOUS})) == ["Glorious Electronics", "GE/26-27/000123", "2026-12-02"]
        assert rows(GLORIOUS) == [["NB10W-TW01B-V1", "Omron", 4]]

    def test_is_recognised_as_glorious_even_though_a_row_names_omron(self):
        assert rule_for(GLORIOUS).name == "Glorious Electronics"


def dics(row: str) -> str:
    return f"""Tax Invoice Original For Recipient
Digital Instruments & Control Systems
Details of Receiver (Billed To): Invoice No. Dated
SAMPLE TRADERS 260000123 04/12/2026
E-Way Bill No Dated
Reference No. & Date Other Reference(s)
ST/2026-27/111 &
04/12/2026
Buyer's Order No. Dated
ST/2026-27/111
Sl.No.
Item Code HSN GST % Quantity Rate per Dis. % Amount
{row}
Packaging and Forwarding Charges 0.00
Sub Total 11,000.00"""


class TestDics:
    def test_takes_the_serial_beside_the_date_as_the_invoice_number(self):
        text = dics("1 S8VK-G48024\n85044029 18.00 2.00 Nos 5,500.00 Nos 0.00 11,000.00\nPower Supply, 480W, 24VDC, 20A")
        assert head(parse_invoice({"full": text})) == ["Digital Instruments & Control Systems", "260000123", "2026-12-04"]
        assert rows(text) == [["S8VK-G48024", "Power Supply, 480W, 24VDC, 20A", 2]]

    def test_reads_a_photo_where_the_figures_share_the_codes_line(self):
        text = dics("1 S8VK-G48024 85044029 18.00 2.00 Nos 5,500.00 Nos 0.00 11,000.00\nPower Supply, 480W, 24VDC, 20A")
        assert rows(text) == [["S8VK-G48024", "Power Supply, 480W, 24VDC, 20A", 2]]


def pages(supplier: str, rows_per_page: list[list[str]]) -> str:
    """A long invoice: each page repeats the supplier, the buyer and the column headings (with IGST)."""
    out = []
    for i, rows_on_page in enumerate(rows_per_page):
        body = "\n".join(rows_on_page)
        out.append(f"""Original for Recipient Page {i + 1} of {len(rows_per_page)}
{supplier}
TAX INVOICE Invoice No TI-22223333 Date : 08-Dec-2026
Name & Address of Consignee (Ship To) : 1 Name & Address of Buyer (Bill To) : 2
SAMPLE TRADERS SAMPLE TRADERS
Plot 9, Sample Estate Plot 9, Sample Estate
Sr. Item Code HSN / Qty Rate Taxable IGST CGST SGST/UTGST GST Cess
Discount Additions
{body}""")
    return "\n".join(out)


def row(n: int, code: str, qty: int, model: str) -> str:
    return (
        f"{n} {code} 85371090 {qty}.000 100.00 {qty * 100}.00 18.00% 0.00% 0.00% 0.00%\n"
        f"{model}- PC {qty * 100}.00 18.00 0.00 0.00 0.00\nPO No./Date.: 10{n}/SAMPLE 01-Dec-2026\nPick Slip No.- 8000000{n}"
    )


BOOK = [
    [row(1, "NX010140D", 2, "NX102-1200"), row(2, "R8D10009D", 8, "R88D-1SN15H-ECT")],
    [row(3, "MKSN8494C", 20, "MKS2PIN AC230 BY OMZ"), row(4, "S8VK3001B", 1, "S8VK-T24024")],
    [row(5, "NX020182D", 5, "NX-ID5442"), "Total 36.000 3600.00 3600.00 648.00 0.00 0.00 0.00\nGrand Total 4248.00"],
]


class TestInvoicesLongerThanAPage:
    def test_omron_reads_the_rows_on_every_page(self):
        lines = parse_invoice({"full": pages("OMRON AUTOMATION PVT LTD", BOOK)})["lines"]
        assert [[l["productCode"], l["description"], l["orderedQty"]] for l in lines] == [
            ["NX010140D", "NX102-1200", 2],
            ["R8D10009D", "R88D-1SN15H-ECT", 8],
            ["MKSN8494C", "MKS2PIN AC230", 20],
            ["S8VK3001B", "S8VK-T24024", 1],
            ["NX020182D", "NX-ID5442", 5],
        ]
        assert sum(l["orderedQty"] for l in lines) == 36

    def test_the_general_reader_carries_on_over_pages_too(self):
        lines = parse_invoice({"full": pages("SAMPLE CONTROLS PVT LTD", BOOK)})["lines"]
        assert [[l["productCode"], l["orderedQty"]] for l in lines] == [
            ["NX010140D", 2], ["R8D10009D", 8], ["MKSN8494C", 20], ["S8VK3001B", 1], ["NX020182D", 5],
        ]
