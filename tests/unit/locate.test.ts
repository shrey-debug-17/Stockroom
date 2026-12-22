import { describe, expect, it } from "vitest";
import { linesOf, locate, printedArea, type Word } from "../../client/src/ocr/locate";

/** Words set out like print: each is 0.01 wide a letter and 0.012 tall. */
function print(...rows: [x: number, y: number, text: string, page?: number][]): Word[] {
  return rows.flatMap(([x, y, text, page = 1]) => {
    let at = x;
    return text.split(" ").map((t) => {
      const word = { text: t, page, x: at, y, w: t.length * 0.01, h: 0.012 };
      at += word.w + 0.01;
      return word;
    });
  });
}

const paper = linesOf(
  print(
    [0.05, 0.1, "Example Controls Pvt. Ltd."],
    [0.6, 0.1, "EXC-TI88/26-27"],
    [0.8, 0.1, "17-Dec-26"],
    [0.6, 0.2, "LADDER 88"],
    [0.8, 0.2, "17-Dec-26"],
    [0.6, 0.4, "Quantity"],
    [0.75, 0.4, "Rate"],
    [0.05, 0.43, "Panel Display,DC"],
    [0.6, 0.43, "2.00 Nos."],
    [0.75, 0.43, "2.00"],
    [0.06, 0.45, "PD4100WAD"],
    [0.06, 0.47, "SN0000000001 SN0000000002"],
    [0.05, 0.5, "Relay"],
    [0.06, 0.52, "RL-24"],
    [0.6, 0.5, "15 Nos."],
  ),
);
const values = {
  supplier: "Example Controls Pvt. Ltd.",
  invoiceNumber: "EXC-TI88/26-27",
  invoiceDate: "2026-12-17",
  lines: [
    { id: "a", productCode: "PD4100WAD", description: "Panel Display,DC", orderedQty: 2, serials: ["SN0000000001", "SN0000000002"] },
    { id: "b", productCode: "RL-24", description: "Relay", orderedQty: 15, serials: [] },
  ],
};
const at = (key: string, found = locate(paper, values)) => found.find((f) => f.key === key);

describe("locate", () => {
  it("finds each value where it is printed", () => {
    expect(at("supplier")?.rects[0]).toMatchObject({ x: 0.05, y: 0.1 });
    expect(at("number")?.rects[0]).toMatchObject({ x: 0.6, y: 0.1 });
    expect(at("code:a")?.rects[0]).toMatchObject({ x: 0.06, y: 0.45 });
    expect(at("desc:a")?.rects[0]).toMatchObject({ x: 0.05, y: 0.43 });
    expect(at("serials:a")?.rects).toHaveLength(2);
  });

  it("takes the date beside the invoice number, not the same day further down", () => {
    expect(at("date")?.rects[0]).toMatchObject({ x: 0.8, y: 0.1 });
  });

  it("takes the quantity under its heading, not an equal rate", () => {
    expect(at("qty:a")?.rects[0]).toMatchObject({ x: 0.6, y: 0.43 });
    expect(at("qty:b")?.rects[0]).toMatchObject({ x: 0.6, y: 0.5 });
  });

  it("finds a value that was corrected after a misread letter", () => {
    const found = locate(paper, { ...values, invoiceNumber: "EXC-T188/26-27", lines: [{ ...values.lines[0]!, productCode: "PD41O0WAD" }] });
    expect(at("number", found)?.rects[0]?.x).toBe(0.6);
    expect(at("code:a", found)?.rects[0]?.y).toBe(0.45);
  });

  it("leaves out what isn't printed instead of guessing", () => {
    const found = locate(paper, { supplier: "Some Other Company", invoiceNumber: "ZZ-1", invoiceDate: "2020-01-01", lines: [{ id: "x", productCode: "QQQ-999", description: "Motor", orderedQty: 7, serials: [] }] });
    expect(found).toEqual([]);
  });

  it("follows the rows when a code is listed twice, onto the next page too", () => {
    const twice = linesOf(print([0.6, 0.3, "Qty"], [0.05, 0.4, "RL-24"], [0.6, 0.4, "5"], [0.05, 0.5, "RL-24"], [0.6, 0.5, "5"]));
    const next = linesOf(print([0.6, 0.3, "Qty", 2], [0.05, 0.4, "RL-24", 2], [0.6, 0.4, "5", 2]));
    const line = (id: string) => ({ id, productCode: "RL-24", description: "", orderedQty: 5, serials: [] });
    const found = locate([...twice, ...next], { supplier: "", invoiceNumber: "", invoiceDate: null, lines: [line("1"), line("2"), line("3")] });
    expect(["1", "2", "3"].map((id) => [at(`code:${id}`, found)?.page, at(`code:${id}`, found)?.rects[0]?.y])).toEqual([[1, 0.4], [1, 0.5], [2, 0.4]]);
    expect(at("qty:2", found)?.rects[0]?.y).toBe(0.5);
  });

  it("boxes a code and a description printed as one word separately", () => {
    const joined = linesOf(print([0.1, 0.4, "PSX-C1/8^12-24VDC(ST3)^"], [0.6, 0.4, "25"]));
    const found = locate(joined, { supplier: "", invoiceNumber: "", invoiceDate: null, lines: [{ id: "j", productCode: "PSX-C1/8", description: "12-24VDC(ST3)", orderedQty: 25, serials: [] }] });
    expect(at("code:j", found)?.rects[0]).toMatchObject({ x: 0.1 });
    expect(at("code:j", found)?.rects[0]?.w).toBeCloseTo(0.08);
    expect(at("desc:j", found)?.rects[0]?.x).toBeCloseTo(0.19);
    expect(at("qty:j", found)?.rects[0]?.x).toBe(0.6);
  });

  it("takes the supplier's large heading over its small print below", () => {
    const heading = [{ text: "Example", page: 1, x: 0.1, y: 0.02, w: 0.2, h: 0.03 }, { text: "Controls", page: 1, x: 0.32, y: 0.02, w: 0.23, h: 0.03 }];
    expect(at("supplier", locate([heading, ...linesOf(print([0.7, 0.9, "Example Controls"]))], { ...values, supplier: "Example Controls", lines: [] }))?.rects[0]?.y).toBe(0.02);
  });

  it("prefers a normal box over one stretched across the page", () => {
    const stretched = [{ text: "EXC-TI88/26-27", page: 1, x: 0.2, y: 0.1, w: 0.54, h: 0.012 }];
    expect(at("number", locate([stretched, ...paper], values))?.rects[0]?.x).toBe(0.6);
  });
});

describe("printedArea", () => {
  it("frames the print and ignores a page with next to none", () => {
    const area = printedArea(paper)!;
    expect(area.x).toBeLessThan(0.06);
    expect(area.y + area.h).toBeLessThan(0.6);
    expect(printedArea(paper.slice(0, 1))).toBeNull();
  });
});
