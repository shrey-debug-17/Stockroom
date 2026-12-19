import { describe, expect, it } from "vitest";
import { checkInvoice } from "../../shared/invoiceCheck";
import { parseInvoice } from "../../shared/invoiceParser";
import { autonicsModel, omronModel, ruleFor } from "../../shared/supplierRules";

/**
 * Each supplier's layout, as the app reads it from the PDF and as OCR reads a phone photo of the
 * printout. Numbers, quantities and parties are made up; only the layouts are real.
 */
const rows = (text: string) => parseInvoice({ full: text }).lines.map((l) => [l.productCode, l.description, l.orderedQty]);

const AUTONICS_COPY = (copy: string) => `Autonics Automation India Pvt. Ltd.
Plot 1, Navi Mumbai 400705
TAX INVOICE ${copy}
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
Total 15 23,010.00`;

describe("Autonics", () => {
  it("reads each row's model, options and quantity from the PDF, from the first copy only", () => {
    const pdf = ["Original for Buyer", "Duplicate for Transporter", "Triplicate for Supplier"].map(AUTONICS_COPY).join("\n");
    const found = parseInvoice({ full: pdf });
    expect([found.supplier, found.invoiceNumber, found.invoiceDate]).toEqual(["Autonics Automation India Pvt. Ltd.", "AUTO/26-27/1234", "2026-12-05"]);
    expect(rows(pdf)).toEqual([
      ["PSQ-C1C-RC1/8", "12-24VDC(STS303)", 12],
      ["TCN4S-24R", "100-240VAC", 3],
    ]);
  });

  it("reads a phone photo: caret read as * or A, HSN garbled, an amount misread", () => {
    const photo = `Autonics Automat ion India Pvt . Ltd.
TAX INVOICE Original for Buyer
Invoice Dated
AUT0/26-27/1234 05-12-2026
SINo Description of Goods HSN/SAC | Quantity Rate Disc Amaunt
1 [B2PB-B1D*24VDCACAP NO PRINTING es3t1oe0 20 322.00 0% 8,440.00
INTEREST 0.00
Total 20 7,588.00`;
    const found = parseInvoice({ full: photo });
    expect([found.supplier, found.invoiceNumber, found.invoiceDate]).toEqual(["Autonics Automation India Pvt. Ltd.", "AUTO/26-27/1234", "2026-12-05"]);
    expect(rows(photo)).toEqual([["B2PB-B1D", "24VDC CAP NO PRINTING", 20]]);
  });

  it("splits the model from its options however the caret came out", () => {
    expect(autonicsModel("B2PB-B1D^24VDC^CAP NO PRINTING")).toEqual({ model: "B2PB-B1D", options: "24VDC CAP NO PRINTING" });
    expect(autonicsModel("B2PB-B1D~24VDC")).toEqual({ model: "B2PB-B1D", options: "24VDC" });
    expect(autonicsModel("B2PB-B1D24VDCCAP")).toEqual({ model: "B2PB-B1D", options: "24VDC CAP" });
  });
});

const OMRON = `Original for Recipient Page 1 of 1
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
Total 46.000 19000.00 19000.00 3420.00 0.00 0.00 0.00`;

describe("Omron", () => {
  it("keeps Omron's item code, puts the model under it, and skips PO and pick slip lines", () => {
    const found = parseInvoice({ full: OMRON });
    expect([found.supplier, found.invoiceNumber, found.invoiceDate]).toEqual(["Omron Automation Pvt. Ltd.", "TI-12345678", "2026-12-07"]);
    expect(rows(OMRON)).toEqual([
      ["E2B 7032G", "E2B-S08KN02-MC-B1", 40],
      ["E2B 2076A", "E2B-S08KN04-WP-C1 2M", 6],
    ]);
  });

  it("cuts the truncated tail off the model", () => {
    expect(omronModel("S8FS-G60024CD- PC 21000.00 3780.00")).toBe("S8FS-G60024CD");
    expect(omronModel("3G3MX2-A4007-V2-")).toBe("3G3MX2-A4007-V2");
  });
});

const AVINYA = (row: string) => `Tax Invoice (ORIGINAL FOR RECIPIENT)
AVINYA ENGINEERS PVT. LTD.
Invoice No. Dated
AEPL/26-27/045 03-Dec-26
Sl Description of Goods HSN/SAC Quantity Rate per Disc. % Amount
No.
${row}
CGST@9% 9 % 22.50
Total`;

describe("Avinya", () => {
  it("leaves out RMS credits: a service has nothing to receive, so emailed copies are skipped", () => {
    const text = AVINYA("1 RMS credits 85413090 1.00 nos 250.00 nos 250.00\n1 Month RMS Credit");
    const found = parseInvoice({ full: text });
    expect([found.supplier, found.invoiceNumber, found.invoiceDate]).toEqual(["Avinya Engineers Pvt. Ltd.", "AEPL/26-27/045", "2026-12-03"]);
    expect(found.lines).toEqual([]);
    expect(found.services).toEqual(["RMS credits"]);
    expect(checkInvoice(text)).toEqual({ ok: false, reason: "It's for a service (RMS credits), with no goods to receive." });
  });

  it("reads goods rows in the same layout", () => {
    expect(rows(AVINYA("1 Proximity Sensor E2E-X5ME1 85365090 10.00 nos 900.00 nos 9,000.00"))).toEqual([["E2E-X5ME1", "Proximity Sensor", 10]]);
  });
});

const GLORIOUS = `Glorious Electronics
GSTIN: 00AAAAA0000A0Z0 TAX INVOICE
Invoice No : GE/26-27/000123 Place Of Supply : Gujarat (24)
Invoice Date : 02/12/2026 Sales person : Sample
Due Date : 09/12/2026
P.O.# : PI/26-27/000456
SR
NO Item & Description HSN/SAC Brand Qty Rate Amount
1 NB10W-TW01B-V1 85389000 Omron 4 18,000.00 72,000.00
SKU : 012345 pcs
Sub Total 72,000.00`;

describe("Glorious", () => {
  it("reads the brand as the description, ignores the SKU line, and takes the invoice date, not the due date", () => {
    const found = parseInvoice({ full: GLORIOUS });
    expect([found.supplier, found.invoiceNumber, found.invoiceDate]).toEqual(["Glorious Electronics", "GE/26-27/000123", "2026-12-02"]);
    expect(rows(GLORIOUS)).toEqual([["NB10W-TW01B-V1", "Omron", 4]]);
  });

  it("is recognised as Glorious even though a row names Omron", () => {
    expect(ruleFor(GLORIOUS)?.name).toBe("Glorious Electronics");
  });
});

const DICS = (row: string) => `Tax Invoice Original For Recipient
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
${row}
Packaging and Forwarding Charges 0.00
Sub Total 11,000.00`;

describe("DICS", () => {
  it("takes the serial beside the date as the invoice number, not our sales order", () => {
    const text = DICS("1 S8VK-G48024\n85044029 18.00 2.00 Nos 5,500.00 Nos 0.00 11,000.00\nPower Supply, 480W, 24VDC, 20A");
    const found = parseInvoice({ full: text });
    expect([found.supplier, found.invoiceNumber, found.invoiceDate]).toEqual(["Digital Instruments & Control Systems", "260000123", "2026-12-04"]);
    expect(rows(text)).toEqual([["S8VK-G48024", "Power Supply, 480W, 24VDC, 20A", 2]]);
  });

  it("reads a photo where the figures share the code's line, not the GST rate as the quantity", () => {
    const text = DICS("1 S8VK-G48024 85044029 18.00 2.00 Nos 5,500.00 Nos 0.00 11,000.00\nPower Supply, 480W, 24VDC, 20A");
    expect(rows(text)).toEqual([["S8VK-G48024", "Power Supply, 480W, 24VDC, 20A", 2]]);
  });
});

/** A long invoice: each page repeats the supplier, the buyer and the column headings (with IGST). */
function pages(supplier: string, rowsPerPage: string[][]): string {
  return rowsPerPage
    .map(
      (rowsOnPage, i) => `Original for Recipient Page ${i + 1} of ${rowsPerPage.length}
${supplier}
TAX INVOICE Invoice No TI-22223333 Date : 08-Dec-2026
Name & Address of Consignee (Ship To) : 1 Name & Address of Buyer (Bill To) : 2
SAMPLE TRADERS SAMPLE TRADERS
Plot 9, Sample Estate Plot 9, Sample Estate
Sr. Item Code HSN / Qty Rate Taxable IGST CGST SGST/UTGST GST Cess
Discount Additions
${rowsOnPage.join("\n")}`,
    )
    .join("\n");
}
const row = (n: number, code: string, qty: number, model: string) =>
  `${n} ${code} 85371090 ${qty}.000 100.00 ${qty * 100}.00 18.00% 0.00% 0.00% 0.00%\n${model}- PC ${qty * 100}.00 18.00 0.00 0.00 0.00\nPO No./Date.: 10${n}/SAMPLE 01-Dec-2026\nPick Slip No.- 8000000${n}`;

describe("invoices longer than a page", () => {
  const book = [
    [row(1, "NX010140D", 2, "NX102-1200"), row(2, "R8D10009D", 8, "R88D-1SN15H-ECT")],
    [row(3, "MKSN8494C", 20, "MKS2PIN AC230 BY OMZ"), row(4, "S8VK3001B", 1, "S8VK-T24024")],
    [row(5, "NX020182D", 5, "NX-ID5442"), "Total 36.000 3600.00 3600.00 648.00 0.00 0.00 0.00\nGrand Total 4248.00"],
  ];

  it("Omron: reads the rows on every page, not just the first", () => {
    const found = parseInvoice({ full: pages("OMRON AUTOMATION PVT LTD", book) });
    expect(found.lines.map((l) => [l.productCode, l.description, l.orderedQty])).toEqual([
      ["NX010140D", "NX102-1200", 2],
      ["R8D10009D", "R88D-1SN15H-ECT", 8],
      ["MKSN8494C", "MKS2PIN AC230", 20],
      ["S8VK3001B", "S8VK-T24024", 1],
      ["NX020182D", "NX-ID5442", 5],
    ]);
    expect(found.lines.reduce((t, l) => t + l.orderedQty!, 0)).toBe(36);
  });

  it("the general reader carries on over pages too, for a supplier without a rule", () => {
    const found = parseInvoice({ full: pages("SAMPLE CONTROLS PVT LTD", book) });
    expect(found.lines.map((l) => [l.productCode, l.orderedQty])).toEqual([
      ["NX010140D", 2],
      ["R8D10009D", 8],
      ["MKSN8494C", 20],
      ["S8VK3001B", 1],
      ["NX020182D", 5],
    ]);
  });
});
