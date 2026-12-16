import { describe, expect, it } from "vitest";
import { parseInvoice } from "../../shared/invoiceParser";

// Text-only regression data. The tax IDs, addresses and buyer are made up, and the
// original invoice image is deliberately not part of the project.
const CLEAN = `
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
`;

const NOISY = `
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
`;

const EXPECTED_LINE = { productCode: "B2PB-B1D", orderedQty: 20, unit: "units" };

describe("invoice regression: AUTO/26-27/3316", () => {
  it.each([["clean text", CLEAN], ["noisy photo text", NOISY]])("reads every field from %s", (_name, full) => {
    const result = parseInvoice({ full });
    expect(result.supplier).toBe("Autonics Automation India Pvt. Ltd.");
    expect(result.invoiceNumber).toBe("AUTO/26-27/3316");
    expect(result.invoiceDate).toBe("2026-12-14");
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject(EXPECTED_LINE);
  });

  it("combines focused passes when the full page lost the header and the row", () => {
    const result = parseInvoice({
      full: "TAX INVOICE\nomation India Pvt. Ltd,\nGSTIN/UIN: 27ABCDE1234F1Z5\nTotal 20 Units",
      header: "Autonics Aut\nomation India Pvt. Ltd,\nlnvoice N0.\n~ _ |\nAUTO/26-27/3316\n14-12-2026",
      items: "1 82PB-B1D 85365090 20 Units 450.00 Units 9,000.00",
      codes: "B2PB-B1D\nB2PB-B1D",
    });
    expect(result.supplier).toBe("Autonics Automation India Pvt. Ltd.");
    expect(result.invoiceNumber).toBe("AUTO/26-27/3316");
    expect(result.invoiceDate).toBe("2026-12-14");
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject(EXPECTED_LINE);
  });
});

describe("supplier", () => {
  const supplier = (full: string) => parseInvoice({ full }).supplier;

  it("rebuilds a name split inside a word", () => {
    expect(supplier("Autonics Aut\nomation India Pvt. Ltd,\nGSTIN: 27ABCDE1234F1Z5")).toBe("Autonics Automation India Pvt. Ltd.");
  });
  it("rebuilds a name split between words", () => {
    expect(supplier("Autonics Automation\nIndia Pvt. Ltd.\nPune 411001")).toBe("Autonics Automation India Pvt. Ltd.");
    expect(supplier("Autonics Automation India\nPvt. Ltd.\nPune 411001")).toBe("Autonics Automation India Pvt. Ltd.");
  });
  it("does not pull in the title, address or tax lines around it", () => {
    expect(supplier("TAX INVOICE\nOriginal for Recipient\nAcme Switchgear Pvt Ltd\nPlot 4, MIDC Road\nCIN: U12345MH2010PTC123456")).toBe(
      "Acme Switchgear Pvt. Ltd.",
    );
    expect(supplier("Plot 9, Example Road\nIndia Pvt. Ltd.")).not.toMatch(/plot|road/i);
    expect(supplier("GSTIN: 27ABCDE1234F1Z5\nAcme Switchgear Private Limited")).toBe("Acme Switchgear Private Limited");
  });
  it("picks the seller, not the buyer", () => {
    expect(supplier("Bill To:\nSample Panels Private Limited\nInvoice No: 12\nfor Acme Switchgear LLP\nAuthorised Signatory")).toBe("Acme Switchgear LLP");
  });
  it("reads a labelled supplier that is not a company", () => {
    expect(supplier("Supplier: Shah Hardware Stores\nInvoice No: SH-101")).toBe("Shah Hardware Stores");
  });
});

describe("invoice number", () => {
  const number = (full: string) => parseInvoice({ full }).invoiceNumber;

  it("never returns a tax ID, date or other reference", () => {
    expect(number("Invoice No.\nGSTIN: 27ABCDE1234F1Z5\nCIN: U12345MH2010PTC123456\nPAN: ABCDE1234F\n14-12-2026")).toBe("");
    expect(number("Invoice No.\n27ABCDE1234F1Z5\nU12345MH2010PTC123456\nABCDE1234F")).toBe("");
    expect(number("Buyer's Order No. PO/26-27/99\nInvoice No. INV-2044")).toBe("INV-2044");
    expect(number("e-Way Bill No. 271234567890\nInvoice No. 4471")).toBe("4471");
  });
  it("looks past noise to a value further down the header", () => {
    expect(number("Invoice No.\n~ = . |\nPlot 12 Example Road\nPune 411001\nPhone: 02012345678\nAUTO/26-27/3316")).toBe("AUTO/26-27/3316");
  });
  it("checks later invoice labels when the first has no value", () => {
    expect(number("Invoice No. Dated\nDelivery Note\nSl Description Qty Rate\nInvoice Number: GST-118")).toBe("GST-118");
  });
});

describe("order lines", () => {
  const lines = (full: string) => parseInvoice({ full }).lines;

  it("reads several rows and leaves HSN, rate and amount out of the quantity", () => {
    const result = lines(`Sl Description HSN Qty Rate Amount
1 PR12-4DN Proximity Sensor 85365090 5 Nos 900.00 4,500.00
2 TCN4S-24R Temperature Controller 90321010 1,200 Pcs 10.00 12,000.00
Total 1,205`);
    expect(result).toEqual([
      { productCode: "PR12-4DN", description: "Proximity Sensor", orderedQty: 5, unit: "units" },
      { productCode: "TCN4S-24R", description: "Temperature Controller", orderedQty: 1200, unit: "units" },
    ]);
  });
  it("works the quantity out from rate and amount when no unit is printed", () => {
    expect(lines("Description HSN Qty Rate Amount\n1 PR12-4DN 85365090 5 900.00 4,500.00")[0]!.orderedQty).toBe(5);
  });
  it("picks up a quantity that OCR put on the next line", () => {
    expect(lines("Description HSN Qty Rate Amount\n1 B2PB-B1D 85365090\n20 Units 450.00 9,000.00\nTotal")[0]).toMatchObject(EXPECTED_LINE);
  });
  it("leaves an unreadable quantity empty instead of guessing", () => {
    expect(lines("Description HSN Qty Rate Amount\n1 B2PB-B1D 85365090 ?? 45O.0O\nTotal")[0]).toMatchObject({ productCode: "B2PB-B1D", orderedQty: null });
  });
  it("keeps two products apart when their codes differ by a look-alike character", () => {
    const result = lines("Description HSN Qty Rate Amount\n1 X8-100 4 Nos 1.00 4.00\n2 XB-100 6 Nos 1.00 6.00\nTotal");
    expect(result.map((l) => [l.productCode, l.orderedQty])).toEqual([["X8-100", 4], ["XB-100", 6]]);
  });
  it("returns nothing for unreadable text", () => {
    expect(parseInvoice({ full: "~~ .. |" })).toEqual({ supplier: "", invoiceNumber: "", invoiceDate: null, lines: [] });
  });
});
