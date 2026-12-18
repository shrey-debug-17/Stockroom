import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { parseInvoice } from "../../shared/invoiceParser";
import { headingFromOcrLines, headingFromPdfItems, linesFromPdfItems } from "../../shared/pdfText";

/**
 * Regression for an invoice whose rows carry the buyer's PO number, a pick slip and a slip number
 * under each product, with "PC" printed under the quantity. Each PO line used to become a
 * product line of its own ("697-10/LADDER"). Built as a real PDF and read back with PDF.js, the
 * way the app reads a digital invoice.
 */
type Row = [sl: string, code: string, model: string, qty: string, po: string];
const ROWS: Row[] = [
  ["1", "3G3M3231H", "3G3MX2-A4007-V2-", "1.000", "785/LADDER 10-Dec-2026"],
  ["2", "3G3M3231H", "3G3MX2-A4007-V2-", "7.000", "697-09/LADDER 10-Dec-2026"],
  ["3", "3G3M3231H", "3G3MX2-A4007-V2-", "7.000", "697-10/LADDER"],
  ["4", "3G3M3231H", "3G3MX2-A4007-V2-", "7.000", "697-11/LADDER"],
  ["5", "3G3M3231H", "3G3MX2-A4007-V2-", "6.000", "697-12/LADDER 10-Dec-2026"],
  ["6", "3G3M3235M", "3G3MX2-A4040-V2-", "4.000", "785/LADDER 10-Dec-2026"],
  ["7", "E2B 2076A", "E2B-S08KN04-WP-C1 2M OMI-", "104.000", "574/LADDER/01OCT_PROMO 24-Sep-2026"],
  ["8", "E2B 2076A", "E2B-S08KN04-WP-C1 2M OMI-", "22.000", "574/LADDER/01OCT_PROMO 24-Sep-2026"],
];

async function invoicePdf(header: string[], options: { charges?: boolean; unitBelow?: boolean } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const put = (text: string, x: number, y: number, size = 8, f = font) => page.drawText(text, { x, y, size, font: f });
  put("TAX INVOICE", 230, 810, 16, bold);
  put("SAMPLE AUTOMATION SOLUTIONS PVT LTD", 40, 785, 14, bold);
  put("Plot 7, MIDC Bhosari, Pune 411026", 40, 772);
  put("GSTIN/UIN: 27AAACS1234F1Z5", 40, 762);
  header.forEach((line, i) => put(line, 40, 740 - i * 11));
  put("Buyer (Bill to)", 40, 690);
  put("Ladder Controls Pvt Ltd", 40, 680);
  put("Sl Description of Goods HSN/SAC Quantity Rate per Amount", 40, 655);
  let y = 640;
  for (const [sl, code, model, qty, po] of ROWS) {
    const rate = "92,000.00";
    const amount = (Number(qty) * 92000).toLocaleString("en-IN", { minimumFractionDigits: 2 });
    put(sl, 40, y);
    put(code, 55, y);
    put("85044010", 250, y);
    put(options.unitBelow === false ? `${qty} PC` : qty, 320, y);
    put(rate, 380, y);
    put(model, 55, y - 10);
    if (options.unitBelow !== false) put("PC", 330, y - 10);
    put(amount, 470, y - 10);
    put(`PO No./Date.: ${po}`, 55, y - 20, 7);
    put("Pick Slip No.- 81310270", 55, y - 29, 7);
    put(`Slip No.- 6120${sl}2922`, 55, y - 38, 7);
    y -= 52;
  }
  if (options.charges) {
    put("Freight Charges 996511 1 Nos 1,500.00 1,500.00", 55, y);
    put("Packing & Forwarding Charges 500.00", 55, y - 10);
    y -= 24;
  }
  put("Total 158.000 PC", 40, y);
  const bytes = await doc.save();
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: bytes, disableFontFace: true, useSystemFonts: false });
  const pdf = await task.promise;
  const first = await pdf.getPage(1);
  const { items } = await first.getTextContent();
  const text = { full: linesFromPdfItems(items), heading: headingFromPdfItems(items, first.view[3]) };
  await task.destroy();
  return text;
}

const EXPECTED = ROWS.map(([, code, model, qty]) => [code, Number(qty), model.replace(/-$/, "")]);

describe("invoice with PO and slip numbers under each product", () => {
  it("lists only the products, with their quantities and model numbers", async () => {
    const found = parseInvoice(await invoicePdf(["Invoice No. Dated", "SAS/26-27/1182 11-Dec-2026"]));
    expect(found.lines.map((l) => [l.productCode, l.orderedQty, l.description])).toEqual(EXPECTED);
    expect(found.lines.some((l) => /LADDER|PO No/i.test(l.productCode + l.description))).toBe(false);
  });

  it("reads the same rows when the unit is printed beside the quantity", async () => {
    const found = parseInvoice(await invoicePdf(["Invoice No. Dated", "SAS/26-27/1182 11-Dec-2026"], { unitBelow: false }));
    expect(found.lines.map((l) => [l.productCode, l.orderedQty])).toEqual(EXPECTED.map(([c, q]) => [c, q]));
  });

  it("leaves freight, delivery and forwarding charges out of the products", async () => {
    const found = parseInvoice(await invoicePdf(["Invoice No. Dated", "SAS/26-27/1182 11-Dec-2026"], { charges: true }));
    expect(found.lines).toHaveLength(8);
  });

  it("takes the supplier from the heading in the largest type, not the title", async () => {
    const text = await invoicePdf(["Invoice No. Dated", "SAS/26-27/1182 11-Dec-2026"]);
    expect(text.heading.split("\n").slice(0, 2)).toEqual(["TAX INVOICE", "SAMPLE AUTOMATION SOLUTIONS PVT LTD"]);
    expect(parseInvoice(text).supplier).toBe("SAMPLE AUTOMATION SOLUTIONS Pvt. Ltd.");
  });
});

describe("invoice number and order number", () => {
  it("prefers the invoice number when both are printed", async () => {
    const found = parseInvoice(
      await invoicePdf(["Invoice No. Dated Buyer's Order No. Dated", "SAS/26-27/1182 11-Dec-2026 785/LADDER 10-Dec-2026"]),
    );
    expect(found.invoiceNumber).toBe("SAS/26-27/1182");
    expect(found.invoiceDate).toBe("2026-12-11");
  });

  it("uses the order number when there is no invoice number", async () => {
    const found = parseInvoice(await invoicePdf(["Order No.: 785/LADDER Dated 10-Dec-2026"]));
    expect(found.invoiceNumber).toBe("785/LADDER");
  });

  it("never takes an order number from the product rows", async () => {
    const found = parseInvoice(await invoicePdf(["Dated 11-Dec-2026"]));
    expect(found.invoiceNumber).toBe("");
  });
});

describe("charges among plain-text rows", () => {
  it("skips each kind of charge line", () => {
    const text = [
      "Sl Description HSN Quantity Rate Amount",
      "1 B2PB-B1D Proximity sensor 85365090 20 Nos 450.00 9,000.00",
      "2 Freight charges 996511 1 Nos 800.00 800.00",
      "3 Delivery Charges 1 Nos 300.00 300.00",
      "4 P&F 1 Nos 200.00 200.00",
      "5 Frt. 1 Nos 100.00 100.00",
      "6 CSTC-E80LN Counter 85437099 5 Nos 1,200.00 6,000.00",
      "Total 30 Nos",
    ].join("\n");
    expect(parseInvoice({ full: text }).lines.map((l) => [l.productCode, l.orderedQty])).toEqual([
      ["B2PB-B1D", 20],
      ["CSTC-E80LN", 5],
    ]);
  });

  it("keeps product codes that only start like a reference word", () => {
    const text = ["Description HSN Quantity Rate Amount", "1 LOT-5A Lamp holder 85365090 10 Nos 45.00 450.00", "Total"].join("\n");
    expect(parseInvoice({ full: text }).lines[0]).toMatchObject({ productCode: "LOT-5A", orderedQty: 10 });
  });
});

describe("heading from a scanned invoice", () => {
  it("finds the largest line near the top", () => {
    const lines = [
      { text: "Shree Ganesh Traders", top: 0.03, bottom: 0.07 },
      { text: "Shop 4, Market Yard, Pune", top: 0.08, bottom: 0.095 },
      { text: "Invoice No. SGT-77", top: 0.12, bottom: 0.135 },
      { text: "Description Qty Rate", top: 0.3, bottom: 0.315 },
      { text: "Big footer note", top: 0.9, bottom: 0.95 },
    ];
    expect(headingFromOcrLines(lines)).toBe("Shree Ganesh Traders");
    expect(parseInvoice({ full: lines.map((l) => l.text).join("\n"), heading: headingFromOcrLines(lines) }).supplier).toBe("Shree Ganesh Traders");
  });
});
