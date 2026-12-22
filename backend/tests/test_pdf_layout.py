"""
A digital invoice built as a real PDF and read back the way the server reads emailed invoices.
Its rows carry the buyer's PO number, a pick slip and a slip number under each product, with "PC"
printed under the quantity; each PO line used to become a product line of its own.
"""

import io

from reportlab.pdfgen import canvas

from backend.rules.invoice_parser import parse_invoice
from backend.rules.pdf_text import pdf_text

ROWS = [
    ("1", "3G3M3231H", "3G3MX2-A4007-V2-", "1.000", "111/SAMPLE 10-Dec-2026"),
    ("2", "3G3M3231H", "3G3MX2-A4007-V2-", "7.000", "222-09/SAMPLE 10-Dec-2026"),
    ("3", "3G3M3231H", "3G3MX2-A4007-V2-", "7.000", "222-10/SAMPLE"),
    ("4", "3G3M3231H", "3G3MX2-A4007-V2-", "7.000", "222-11/SAMPLE"),
    ("5", "3G3M3231H", "3G3MX2-A4007-V2-", "6.000", "222-12/SAMPLE 10-Dec-2026"),
    ("6", "3G3M3235M", "3G3MX2-A4040-V2-", "4.000", "111/SAMPLE 10-Dec-2026"),
    ("7", "E2B 2076A", "E2B-S08KN04-WP-C1 2M OMI-", "104.000", "333/SAMPLE/01OCT_PROMO 24-Sep-2026"),
    ("8", "E2B 2076A", "E2B-S08KN04-WP-C1 2M OMI-", "22.000", "333/SAMPLE/01OCT_PROMO 24-Sep-2026"),
]
EXPECTED = [[code, float(qty), model.rstrip("-")] for _, code, model, qty, _ in ROWS]


def invoice_pdf(header: list[str], charges: bool = False, unit_below: bool = True) -> dict:
    out = io.BytesIO()
    page = canvas.Canvas(out, pagesize=(595, 842))

    def put(text, x, y, size=8, bold=False):
        page.setFont("Helvetica-Bold" if bold else "Helvetica", size)
        page.drawString(x, y, text)

    put("TAX INVOICE", 230, 810, 16, True)
    put("SAMPLE AUTOMATION SOLUTIONS PVT LTD", 40, 785, 14, True)
    put("Plot 7, MIDC Bhosari, Pune 411026", 40, 772)
    put("GSTIN/UIN: 27AAACS1234F1Z5", 40, 762)
    for i, line in enumerate(header):
        put(line, 40, 740 - i * 11)
    put("Buyer (Bill to)", 40, 690)
    put("Ladder Controls Pvt Ltd", 40, 680)
    put("Sl Description of Goods HSN/SAC Quantity Rate per Amount", 40, 655)
    y = 640
    for sl, code, model, qty, po in ROWS:
        amount = f"{float(qty) * 92000:,.2f}"
        put(sl, 40, y)
        put(code, 55, y)
        put("85044010", 250, y)
        put(qty if unit_below else f"{qty} PC", 320, y)
        put("92,000.00", 380, y)
        put(model, 55, y - 10)
        if unit_below:
            put("PC", 330, y - 10)
        put(amount, 470, y - 10)
        put(f"PO No./Date.: {po}", 55, y - 20, 7)
        put("Pick Slip No.- 81000270", 55, y - 29, 7)
        put(f"Slip No.- 6120{sl}2922", 55, y - 38, 7)
        y -= 52
    if charges:
        put("Freight Charges 996511 1 Nos 1,500.00 1,500.00", 55, y)
        put("Packing & Forwarding Charges 500.00", 55, y - 10)
        y -= 24
    put("Total 158.000 PC", 40, y)
    page.save()
    text, heading = pdf_text(out.getvalue())
    return {"full": text, "heading": heading}


HEADER = ["Invoice No. Dated", "SAS/26-27/1182 11-Dec-2026"]


def rows(found: dict) -> list:
    return [[l["productCode"], l["orderedQty"], l["description"]] for l in found["lines"]]


def test_lists_only_the_products_with_quantities_and_models():
    found = parse_invoice(invoice_pdf(HEADER))
    assert rows(found) == EXPECTED
    assert not any("SAMPLE" in l["productCode"] + l["description"] or "PO No" in l["description"] for l in found["lines"])


def test_reads_the_same_rows_with_the_unit_beside_the_quantity():
    found = parse_invoice(invoice_pdf(HEADER, unit_below=False))
    assert [r[:2] for r in rows(found)] == [e[:2] for e in EXPECTED]


def test_leaves_charges_out_of_the_products():
    assert len(parse_invoice(invoice_pdf(HEADER, charges=True))["lines"]) == 8


def test_takes_the_supplier_from_the_largest_heading_not_the_title():
    text = invoice_pdf(HEADER)
    assert text["heading"].split("\n")[:2] == ["TAX INVOICE", "SAMPLE AUTOMATION SOLUTIONS PVT LTD"]
    assert parse_invoice(text)["supplier"] == "SAMPLE AUTOMATION SOLUTIONS Pvt. Ltd."


def test_invoice_number_and_order_number():
    found = parse_invoice(invoice_pdf(["Invoice No. Dated Buyer's Order No. Dated", "SAS/26-27/1182 11-Dec-2026 111/SAMPLE 10-Dec-2026"]))
    assert (found["invoiceNumber"], found["invoiceDate"]) == ("SAS/26-27/1182", "2026-12-11")
    assert parse_invoice(invoice_pdf(["Order No.: 111/SAMPLE Dated 10-Dec-2026"]))["invoiceNumber"] == "111/SAMPLE"
    assert parse_invoice(invoice_pdf(["Dated 11-Dec-2026"]))["invoiceNumber"] == ""
