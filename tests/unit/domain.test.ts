import { describe, expect, it } from "vitest";
import { findDates, formatDay, isIsoDate } from "../../shared/dates";
import { parseLabel } from "../../shared/labelParser";
import { normaliseUnit, quantityFromLabel, suggestTotal } from "../../shared/quantity";
import { balanceOf, compareCodes, progressOf, reconcile } from "../../shared/reconcile";

describe("dates", () => {
  it.each([
    ["14-12-2026", "2026-12-14"],
    ["14/12/26", "2026-12-14"],
    ["14.12.2026", "2026-12-14"],
    ["14-Dec-26", "2026-12-14"],
    ["14th December 2026", "2026-12-14"],
    ["Dec 14, 2026", "2026-12-14"],
    ["2026-12-14", "2026-12-14"],
    ["12/25/2026", "2026-12-25"],
    ["03-04-2026", "2026-04-03"],
  ])("reads %s", (text, iso) => expect(findDates(text)[0]?.iso).toBe(iso));

  it("rejects impossible dates and financial years", () => {
    expect(findDates("31-02-2026")).toEqual([]);
    expect(findDates("AUTO/26-27/3316")).toEqual([]);
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(formatDay("2026-12-14")).toBe("14-12-2026");
  });
});

describe("carton quantities", () => {
  it("multiplies units per box by boxes", () => {
    expect(suggestTotal(10, 3)).toBe(30);
    expect(suggestTotal(0.1, 3)).toBe(0.3);
    expect(quantityFromLabel({ quantity: 10, unit: "EA" }, 3)).toEqual({ unitsPerBox: 10, perBoxSource: "printed", boxes: 3, total: 30 });
  });
  it("assumes one unit per box, and says so, when nothing is printed", () => {
    expect(quantityFromLabel(null, 4)).toEqual({ unitsPerBox: 1, perBoxSource: "assumed", boxes: 4, total: 4 });
  });
  it("does not convert a label printed in something other than units", () => {
    expect(quantityFromLabel({ quantity: 5, unit: "SETS" })).toMatchObject({ unitsPerBox: 1, perBoxSource: "assumed" });
    expect(quantityFromLabel({ quantity: 5, unit: null })).toMatchObject({ unitsPerBox: 5, perBoxSource: "printed" });
  });
  it("treats EA, Nos, Pcs and Units as the same unit, but not boxes", () => {
    expect(new Set(["EA", "Nos.", "pcs", "Units", "Unit"].map(normaliseUnit))).toEqual(new Set(["units"]));
    expect(normaliseUnit("Box")).toBe("boxes");
  });
});

describe("reconciliation", () => {
  it("keeps received, pending and excess separate", () => {
    expect(balanceOf(20, 10)).toEqual({ ordered: 20, received: 10, pending: 10, excess: 0 });
    expect(balanceOf(20, 25)).toEqual({ ordered: 20, received: 25, pending: 0, excess: 5 });
  });
  it("counts only confirmed receipts on the exact line", () => {
    const result = reconcile(
      [{ id: "a", orderedQty: 20 }, { id: "b", orderedQty: 20 }],
      [
        { invoiceLineId: "a", status: "confirmed", total: 12 },
        { invoiceLineId: "a", status: "voided", total: 100 },
        { invoiceLineId: null, status: "confirmed", total: 100 },
      ],
    );
    expect(result.get("a")).toMatchObject({ received: 12, pending: 8 });
    expect(result.get("b")).toMatchObject({ received: 0, pending: 20 });
    expect(progressOf([...result.values()])).toBe("partial");
  });
  it("tells an OCR look-alike from a different product", () => {
    expect(compareCodes("B2PB-B1D", "b2pb b1d")).toBe("exact");
    expect(compareCodes("B2PB-B1D", "82PB-B1D")).toBe("similar");
    expect(compareCodes("B2PB-B1D", "CSTC-E80LN")).toBe("different");
    expect(compareCodes("B2PB-B1D", "")).toBe("unknown");
  });
});

describe("product labels", () => {
  it("reads the sample current transformer label", () => {
    expect(parseLabel("Autonics\nCURRENT TRANSFORMER (CT)\nCSTC-E80LN\nQTY: 10 EA\nMADE IN KOREA")).toEqual({
      productCode: "CSTC-E80LN",
      productName: "CURRENT TRANSFORMER (CT)",
      manufacturer: "",
      batchCode: "",
      printed: { quantity: 10, unit: "units" },
    });
  });
  it("reads labelled fields and keeps the batch out of the product code", () => {
    expect(parseLabel("Make: Autonics\nDescription: Push button switch\nModel No: B2PB-B1D\nLot No. 26L-0419\nQ'ty 20 PCS\n24VDC 5A")).toEqual({
      productCode: "B2PB-B1D",
      productName: "Push button switch",
      manufacturer: "Autonics",
      batchCode: "26L-0419",
      printed: { quantity: 20, unit: "units" },
    });
  });
  it("reports no quantity when none is printed", () => {
    expect(parseLabel("B2PB-B1D\n24VDC\n14-12-2026").printed).toBeNull();
  });
});
