import { describe, expect, it } from "vitest";
import { lotsOf, modelKey, parseCsv, parseRegister, sheetDate, statusKind } from "../../shared/challanSheet";
import { focusMap, subjectArea } from "../../shared/focus";
import { boxesSeen, onPhoto, countCodeMentions, countLabels, shapesHoldCodes, type Spot } from "../../shared/boxCount";
import { findLabels } from "../../shared/labelFinder";
import { monogram, supplierKey, websiteDomain } from "../../shared/supplier";
import { findDates, formatDay, isIsoDate } from "../../shared/dates";
import { parseLabel } from "../../shared/labelParser";
import { normaliseUnit, quantityFromLabel, suggestTotal } from "../../shared/quantity";
import { allocate, compareLine, balanceOf, compareCodes, codesOf, groupLines, invoiceSpelling, lineForLabel, stockIdentity, stockKey, progressOf, reconcile } from "../../shared/reconcile";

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
  it("reads an importer sticker and the maker's label on a bagged sensor", () => {
    const bag = [
      "Name and address of importer and packer :",
      "Omron Automation Private Limited",
      "6th Floor, B-Block, Sewa Tower, Plot No.19, Sector -18, Udyog Vihar,",
      "Maruti Industrial Complex, Gurugram, Haryana 122008",
      "Code : E2B 2076A",
      "Description : E2B-S08KN04-WP-C1 2M OMI",
      "Name of the product : PROXIMITY SENSOR(PROXIMITY SENSOR)",
      "Quantity : 1 Unit",
      "MRP Rs : Rs.1618.00 ( Incl of all taxes )",
      "Manufactured by : OMI SWITCH(OES) (99686)",
      "Date of Manufacture : Oct-26",
      "Invoice No.: N60871IN",
      "TYPE E2B-S08KN04-WP-C1",
      "PROXIMITY SENSOR 2m",
      "VOLTS.10 to 30 VDC Class2",
      "QTY. 1",
      "LOT No. 19X26HI",
    ].join("\n");
    expect(parseLabel(bag)).toMatchObject({
      productCode: "E2B-S08KN04-WP-C1",
      productName: "PROXIMITY SENSOR",
      batchCode: "19X26HI",
      printed: { quantity: 1, unit: "units" },
    });
    // As the phone actually read it: the start of lines lost, 0 and 8 read as O and B.
    const photo = "Ler prot No.8, Sq,\nTG uriaram, Haryana $1004\nE2B 2076A\nTiption        : E2B-SOBKNO4-WP-C1 2M oMI\n:          the product : PROXIMITY SENSOR(PROXIMITY SENSOR)\nQuantity             $1 Unit\nMRP Rs            1 Rs.1618.00 (Incl of all taxes )";
    expect(parseLabel(photo)).toMatchObject({ productCode: "E2B-SOBKNO4-WP-C1", productName: "PROXIMITY SENSOR", printed: { quantity: 1, unit: "units" } });
  });
  it("keeps the seller's spaced item code when it is the only code", () => {
    expect(parseLabel("Code : E2B 2076A\nQuantity : 1 Unit").productCode).toBe("E2B 2076A");
  });
});

describe("counting boxes from their labels", () => {
  const spot = (x: number, y: number, format = "QRCode") => ({ format, x, y, size: 100 });

  it("counts each label once, even when overlapping views find it twice", () => {
    expect(countLabels([spot(0, 0), spot(400, 0), spot(10, 5), spot(0, 400), spot(405, 398)])).toBe(4);
  });
  it("counts one kind of code, so a label with a QR code and a barcode is one box", () => {
    expect(countLabels([spot(0, 0), spot(0, 150, "EAN-13"), spot(400, 0), spot(400, 150, "EAN-13"), spot(800, 0)])).toBe(3);
  });
  it("counts lines that carry the product code, allowing for OCR look-alikes", () => {
    const text = "SPC1-35-E\nEquipment Name POWER CONTROLLERS\nSPCl-35-E\n5PC1-35-E Power\nsSPC1-35-E\n(FP 31-35-E\nOther SPC1-40-E";
    expect(countCodeMentions(text, "SPC1-35-E")).toBe(4);
    expect(countCodeMentions("B2PB\nB2PB", "B2PB")).toBe(2);
    expect(countCodeMentions("B2PC", "B2PB")).toBe(0);
  });
  it("suggests a count only from two labels up, taking the highest count and shape on a tie", () => {
    const at = (n: number) => Array.from({ length: n }, (_, i) => ({ x: i / 10, y: 0, w: 0.05, h: 0.05 }));
    expect(boxesSeen(at(1), 1, 1)).toBeNull();
    expect(boxesSeen([], 0, 3)).toEqual({ count: 3, by: "text", spots: [], turns: 0 });
    expect(boxesSeen(at(2), 4, 6)).toMatchObject({ count: 6, by: "text", spots: [] });
    expect(boxesSeen(at(3), 6, 3)).toMatchObject({ count: 6, by: "qr" });
    expect(boxesSeen(at(6), 6, 5, 1)).toEqual({ count: 6, by: "labels", spots: at(6), turns: 1 });
  });

  it("trusts only the codes on a close-up, where the patches found are cartons behind it", () => {
    // Positions from a real photo of one sensor bag held up in a warehouse (1800 x 3200).
    const background = [
      { x: 0.073, y: 0.098, w: 0.105, h: 0.048 },
      { x: 0.903, y: 0.349, w: 0.061, h: 0.04 },
      { x: 0, y: 0.401, w: 0.174, h: 0.044 },
    ];
    const onTheBag: Spot[] = [
      { format: "QRCode", x: 0.438 * 1800, y: 0.685 * 3200, size: 103 },
      { format: "EAN13", x: 0.33 * 1800, y: 0.684 * 3200, size: 191 },
    ];
    expect(shapesHoldCodes(background, onTheBag, 1800, 3200)).toBe(false);
    expect(boxesSeen([], countLabels(onTheBag), 0)).toBeNull(); // one item: nothing to suggest
    // Two boxes close up, each label holding its codes: the shapes are right.
    const labels = [
      { x: 0.283, y: 0.394, w: 0.625, h: 0.109 },
      { x: 0.273, y: 0.512, w: 0.619, h: 0.12 },
    ];
    const codes: Spot[] = [
      { format: "EAN13", x: 0.725 * 1125, y: 0.415 * 2000, size: 166 },
      { format: "EAN13", x: 0.716 * 1125, y: 0.538 * 2000, size: 167 },
    ];
    expect(shapesHoldCodes(labels, codes, 1125, 2000)).toBe(true);
    expect(shapesHoldCodes(labels, [], 1125, 2000)).toBe(true);
  });
  it("moves outlines found on a turned photo back onto the photo as taken", () => {
    const r = { x: 0.1, y: 0.2, w: 0.3, h: 0.1 };
    expect(onPhoto([r], 0)).toEqual([r]);
    // Turned once clockwise, the turned photo's top-left corner was the photo's bottom-left.
    const back = onPhoto([r], 1)[0]!;
    expect([back.x, back.y, back.w, back.h].map((n) => +n.toFixed(6))).toEqual([0.2, 0.6, 0.1, 0.3]);
    const twice = onPhoto([r], 2)[0]!;
    expect([twice.x, twice.y].map((n) => +n.toFixed(6))).toEqual([0.6, 0.7]);
  });
  it("finds labels by their shape: white rectangles on cardboard, not the floor or a sheet of paper", () => {
    const [w, h] = [600, 450];
    const px = new Uint8ClampedArray(w * h * 4);
    const paint = (x0: number, y0: number, x1: number, y1: number, rgb: number[]) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) px.set([...rgb, 255], (y * w + x) * 4);
    };
    paint(0, 0, w, h, [168, 140, 104]); // cardboard
    paint(0, 380, w, h, [222, 220, 214]); // pale floor along the bottom
    const labels = [[30, 30], [230, 30], [430, 30], [30, 200], [230, 200], [430, 200]] as const;
    for (const [x, y] of labels) {
      paint(x, y, x + 120, y + 110, [240, 240, 236]);
      paint(x + 10, y + 12, x + 80, y + 20, [30, 30, 30]); // a line of text
      paint(x + 90, y + 70, x + 112, y + 92, [20, 20, 20]); // a QR code
      paint(x, y + 96, x + 120, y + 110, [226, 80, 50]); // the red band
    }
    paint(250, 395, 370, 440, [236, 236, 232]); // a blank pale card on the floor: no print, not a label
    const found = findLabels(px, w, h);
    expect(found).toHaveLength(6);
    expect(found.every((r) => r.y < 0.75)).toBe(true);
    expect(found.map((r) => [Math.round(r.x * w), Math.round(r.y * h)])).toEqual(labels.map(([x, y]) => [x, y]));
  });
  it("sees white labels under a warm lamp", () => {
    const [w, h] = [600, 300];
    const px = new Uint8ClampedArray(w * h * 4);
    const paint = (x0: number, y0: number, x1: number, y1: number, rgb: number[]) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) px.set([...rgb, 255], (y * w + x) * 4);
    };
    paint(0, 0, w, h, [150, 112, 70]); // cardboard, orange under the lamp
    for (const x of [30, 230, 430]) {
      paint(x, 60, x + 120, 170, [235, 214, 170]); // white labels look cream
      paint(x + 10, 72, x + 80, 80, [40, 30, 20]);
      paint(x + 90, 130, x + 112, 152, [30, 24, 16]);
    }
    expect(findLabels(px, w, h)).toHaveLength(3);
  });
  it("finds the small labels on a tall stack, 32 boxes in one photo", () => {
    const [w, h] = [506, 900];
    const px = new Uint8ClampedArray(w * h * 4);
    const paint = (x0: number, y0: number, x1: number, y1: number, rgb: number[]) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) px.set([...rgb, 255], (y * w + x) * 4);
    };
    paint(0, 0, w, h, [120, 124, 128]); // a grey wall above
    paint(0, 230, w, h, [168, 140, 104]); // the stack
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 4; col++) {
        const [x, y] = [20 + col * 122, 255 + row * 80];
        paint(x, y, x + 22, y + 20, [238, 238, 234]); // each label is 1/1000 of the photo
        paint(x + 3, y + 4, x + 14, y + 6, [30, 30, 30]);
        paint(x + 14, y + 11, x + 20, y + 17, [20, 20, 20]);
      }
    }
    expect(findLabels(px, w, h)).toHaveLength(32);
  });
  it("counts one label per box when a second sticker sits against it", () => {
    const [w, h] = [506, 900];
    const px = new Uint8ClampedArray(w * h * 4);
    const paint = (x0: number, y0: number, x1: number, y1: number, rgb: number[]) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) px.set([...rgb, 255], (y * w + x) * 4);
    };
    paint(0, 0, w, h, [168, 140, 104]);
    for (const y of [60, 260, 460, 660]) {
      for (const x of [40, 290]) {
        paint(x + 6, y, x + 76, y + 18, [240, 240, 236]); // "not for retail sale", above the label
        paint(x + 12, y + 6, x + 60, y + 11, [190, 30, 30]);
        paint(x, y + 26, x + 82, y + 96, [240, 240, 236]); // the label
        paint(x + 8, y + 36, x + 60, y + 42, [30, 30, 30]);
        paint(x + 58, y + 64, x + 76, y + 82, [20, 20, 20]);
      }
    }
    expect(findLabels(px, w, h)).toHaveLength(8);
  });
  it("leaves out labels on cartons blurred behind the product in focus", () => {
    const [w, h] = [506, 900];
    const px = new Uint8ClampedArray(w * h * 4);
    const paint = (x0: number, y0: number, x1: number, y1: number, rgb: number[]) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) px.set([...rgb, 255], (y * w + x) * 4);
    };
    paint(0, 0, w, h, [168, 140, 104]);
    // Cartons with labels in the background, then blurred the way a phone blurs them.
    for (const [x, y] of [[20, 20], [200, 20], [380, 20], [20, 780], [200, 780], [380, 780]] as const) {
      paint(x, y, x + 90, y + 70, [240, 240, 236]);
      paint(x + 10, y + 12, x + 70, y + 20, [30, 30, 30]);
      paint(x + 60, y + 40, x + 80, y + 60, [20, 20, 20]);
    }
    for (let pass = 0; pass < 3; pass++) {
      const copy = px.slice();
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          for (let c = 0; c < 3; c++) {
            let sum = 0, n = 0;
            for (let d = -5; d <= 5; d++) {
              const xx = Math.min(w - 1, Math.max(0, x + d));
              sum += copy[(y * w + xx) * 4 + c]!;
              n++;
            }
            px[(y * w + x) * 4 + c] = sum / n;
          }
        }
      }
      const copy2 = px.slice();
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          for (let c = 0; c < 3; c++) {
            let sum = 0, n = 0;
            for (let d = -5; d <= 5; d++) {
              const yy = Math.min(h - 1, Math.max(0, y + d));
              sum += copy2[(yy * w + x) * 4 + c]!;
              n++;
            }
            px[(y * w + x) * 4 + c] = sum / n;
          }
        }
      }
    }
    // The product held up to the camera, sharp, with its label and print.
    paint(140, 300, 370, 620, [200, 200, 205]);
    paint(160, 340, 350, 500, [242, 242, 240]);
    for (let line = 0; line < 6; line++) paint(172, 352 + line * 18, 300 + (line % 3) * 15, 358 + line * 18, [25, 25, 25]);
    paint(300, 440, 340, 490, [15, 15, 15]);
    const labels = findLabels(px, w, h);
    expect(labels).toHaveLength(1);
    expect(labels[0]!.y).toBeGreaterThan(0.3);
    expect(labels[0]!.y).toBeLessThan(0.6);
    const area = subjectArea(focusMap(px, w, h));
    expect(area).not.toBeNull();
    expect(area!.top).toBeGreaterThan(0.25);
    expect(area!.bottom).toBeLessThan(0.75);
  });
  it("reads the whole photo when all of it is in focus", () => {
    const [w, h] = [506, 900];
    const px = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set((x + y) % 6 < 3 ? [30, 30, 30, 255] : [230, 230, 230, 255], (y * w + x) * 4);
    expect(subjectArea(focusMap(px, w, h))).toBeNull();
  });
  it("reads the challan register with its blank and shared quantity cells", () => {
    const csv = [
      "DATE,CHALLAN NO,COMPANY NAME,MODAL NO,LOT NO / S/N.: ,QTY,STATUS,SALES TEAM NAME",
      "02-04-2026,1-101,ACME CONTROLS,AB-1000,S100,2,BILL DONE   (6-4-26),RAVI",
      "02-04-2026,1-101,ACME CONTROLS,AB-1000 ,S101,,BILL DONE   (6-4-26),RAVI",
      "02-04-2026,1-101,ACME CONTROLS,CD-20 (12345),,1,BILL DONE   (6-4-26),RAVI",
      '03-04-2026,2,BETA PANELS,K8-PM2,"19825M,6",10,MATERIAL RETURN (RTS),ASHA',
      '03-04-2026,2,BETA PANELS,K8-PM3,"20825M,4",,MATERIAL RETURN (RTS),ASHA',
      "04-04-2026,3,GAMMA LTD,XY-1,L1,1,1 is at site,ASHA",
      "04-04-2026,3,GAMMA LTD,XY-2,,,1 is at site,ASHA",
      "31-13-2026,4,BAD DATE LTD,ZZ-1,,1,,ASHA",
      ",,,,,,,",
    ].join("\r\n");
    const { challans, problems } = parseRegister(parseCsv(csv).map((cells, i) => ({ n: i + 1, cells })));
    expect(problems).toEqual(['Row 9 (challan 4): the date "31-13-2026" couldn\'t be read. Write it like 02-04-2026.']);
    expect(challans.map((c) => [c.number, c.date, c.company, c.statusKind, c.salesPerson])).toEqual([
      ["1-101", "2026-04-02", "ACME CONTROLS", "billed", "RAVI"],
      ["2", "2026-04-03", "BETA PANELS", "returned", "ASHA"],
      ["3", "2026-04-04", "GAMMA LTD", "trial", "ASHA"],
    ]);
    // Two serial rows of one model under one quantity are one line of 2.
    expect(challans[0]!.lines.map((l) => [l.model, l.qty, l.serials, l.rows])).toEqual([
      ["AB-1000", 2, ["S100", "S101"], [2, 3]],
      ["CD-20 (12345)", 1, [], [4]],
    ]);
    expect(challans[0]!.lines[1]!.key).toBe(modelKey("CD-20"));
    // One quantity for two models, split by the counts in the lot column.
    expect(challans[1]!.lines.map((l) => [l.model, l.qty])).toEqual([["K8-PM2", 6], ["K8-PM3", 4]]);
    // One quantity for two models with nothing to split it by: left for a person.
    expect(challans[2]!.lines.map((l) => l.qty)).toEqual([null, null]);
    expect(challans[2]!.lines[0]!.note).toBe("One quantity (1) is written for XY-1, XY-2. Write each model's quantity in the sheet.");
    expect(["FOR TRIAL", "for trail", "WILL GET BACK", "given on loan", "DEMO UNIT", "for testing"].map(statusKind)).toEqual(Array(6).fill("trial"));
    // Returnable if faulty is a sale, not a trial.
    expect(statusKind("1 is in kalin Technology and 1 is in Tulasi Laser")).toBe("trial");
    expect(statusKind("2 nos lying at customer site")).toBe("trial");
    expect(statusKind("RETURNABLE IF DEFECTIVE")).toBe("other");
    expect(statusKind("FOR TRIAL, BILL DONE (5-6-26)")).toBe("billed");
    expect(statusKind("MATERIAL RETURN (RTS)")).toBe("returned");
    expect(sheetDate(46114)).toBe("2026-04-02");
    expect(sheetDate("2/4/26")).toBe("2026-04-02");
    expect(lotsOf("24725HI:1 / 23725HI:2/22725HI:1")).toEqual([{ lot: "24725HI", qty: 1 }, { lot: "23725HI", qty: 2 }, { lot: "22725HI", qty: 1 }]);
    expect(parseRegister([{ n: 1, cells: ["Name", "Amount"] }]).problems[0]).toMatch(/No heading row/);
  });
  it("keeps stock under the invoice line's code and name, not the phone's misreading", () => {
    const line = { productCode: "3G3MX2-A4015-V2", description: "3G3MX2-A4015-V2 INVERTER 1.5KW" };
    // A misread label code that isn't the line's product: the invoice's code wins.
    expect(stockIdentity({ code: "3G3MX2-A4015-VV2", name: "NOT FOR RETAIL SALE" }, line)).toEqual({ code: "3G3MX2-A4015-V2", name: "INVERTER 1.5KW" });
    // Look-alike characters: spelled as on the invoice.
    expect(stockIdentity({ code: "3G3MX2-A4O15-V2", name: "" }, line).code).toBe("3G3MX2-A4015-V2");
    // A seller's own item code on the invoice, the maker's model on the label: the label's model is kept.
    const seller = { productCode: "E2B 2076A", description: "E2B-S08KN04-WP-C1 2M OMI" };
    expect(stockIdentity({ code: "E2B-S08KN04-WP-C1", name: "PROXIMITY SENSOR" }, seller)).toEqual({ code: "E2B-S08KN04-WP-C1", name: "PROXIMITY SENSOR" });
    expect(stockIdentity({ code: "E2B-S08KN04-WP-C1", name: "" }, seller).name).toBe("2M OMI");
    // No description: the label's name, unless it's sticker text.
    expect(stockIdentity({ code: "X-100", name: "CIRCUIT BREAKER" }, { productCode: "X-100", description: "" }).name).toBe("CIRCUIT BREAKER");
    expect(stockIdentity({ code: "X-100", name: "Not for retail sale" }, { productCode: "X-100", description: "" }).name).toBe("");
  });
  it("keeps one stock item per product code, however its characters were read", () => {
    expect(stockKey("E2B-SOBKNO4-WP-C1", "")).toBe(stockKey("E2B-S08KN04-WP-C1", "PROXIMITY SENSOR"));
    expect(stockKey("E2B-S08KN04-WP-C1", "")).not.toBe(stockKey("E2B-S08KN05-WP-C1", ""));
    expect(stockKey("", "  Current   transformer ")).toBe("name:CURRENT TRANSFORMER");
    expect(stockKey("", "")).toBe("");
    expect(codesOf("E2B-S08KN04-WP-C1", "E2B 2076A", "E2B-S08KN04-WP-C1 2M OMI")).toEqual(["E28508KN04WPC1", "E282076A"]);
    expect(codesOf("", "", "TRIANGLE 2HOLE")).toEqual([]);
  });
  it("takes the invoice's spelling of a code misread by look-alike characters", () => {
    const line = { productCode: "E2B 2076A", description: "E2B-S08KN04-WP-C1 2M OMI" };
    expect(invoiceSpelling(line, "E2B-SOBKNO4-WP-C1")).toBe("E2B-S08KN04-WP-C1");
    expect(invoiceSpelling(line, "E2B-S08KN04-WP-C1")).toBeNull();
    expect(invoiceSpelling(line, "E2B-S08KN05-WP-C1")).toBeNull();
    expect(invoiceSpelling({ productCode: "NX-ID5442", description: "" }, "NX-1D5442")).toBe("NX-ID5442");
  });
  it("reads a stack of labels by majority, so one misread doesn't win", () => {
    const stack = "SSPC1-35-E\nEquipment Name POWER CONTROLLERS\nSPC1-35-E\narthame POW\nSPC1-35-E\nname POWER CONTROLLERS";
    expect(parseLabel(stack)).toMatchObject({ productCode: "SPC1-35-E", productName: "POWER CONTROLLERS" });
  });
  it("reads the product name after an Equipment Name label", () => {
    expect(parseLabel("SPC1-35-E\nEquipment Name: POWER CONTROLLERS\nPower 220VAC").productName).toBe("POWER CONTROLLERS");
  });
});

describe("one product on several invoice lines", () => {
  const line = (id: string, productCode: string, ordered: number, received = 0, description = "") => ({
    id, productCode, description, balance: balanceOf(ordered, received),
  });

  it("groups lines by product code, ignoring case and punctuation", () => {
    const groups = groupLines([line("a", "SA-TB2", 10), line("b", "sa tb2", 8, 3), line("c", "B2PB-B1D", 20), line("d", "", 1), line("e", "", 1)]);
    expect(groups.map((g) => [g.id, g.lines.length, g.balance.ordered, g.balance.pending])).toEqual([
      ["a", 2, 18, 15],
      ["c", 1, 20, 20],
      ["d", 1, 1, 1],
      ["e", 1, 1, 1],
    ]);
  });
  it("fills each line in turn and puts any excess on the last", () => {
    const lines = [{ id: "a", pending: 10 }, { id: "b", pending: 8 }, { id: "c", pending: 10 }];
    expect(allocate(20, lines)).toEqual([{ id: "a", qty: 10 }, { id: "b", qty: 8 }, { id: "c", qty: 2 }]);
    expect(allocate(35, lines)).toEqual([{ id: "a", qty: 10 }, { id: "b", qty: 8 }, { id: "c", qty: 17 }]);
    expect(allocate(5, [{ id: "a", pending: 0 }, { id: "b", pending: 0 }])).toEqual([{ id: "b", qty: 5 }]);
  });
  it("counts split receipts on every line they touch", () => {
    const balances = reconcile([{ id: "a", orderedQty: 10 }, { id: "b", orderedQty: 10 }], [
      { invoiceLineId: "a", status: "confirmed", total: 14, allocations: [{ invoiceLineId: "a", qty: 10 }, { invoiceLineId: "b", qty: 4 }] },
      { invoiceLineId: "b", status: "confirmed", total: 2 },
    ]);
    expect([balances.get("a")!.received, balances.get("b")!.received]).toEqual([10, 6]);
  });
});

describe("suppliers", () => {
  it("folds the ways one supplier is written into one key", () => {
    const names = ["Autonics Automation India Pvt. Ltd.", "AUTONICS AUTOMATION INDIA PRIVATE LIMITED", "Autonics Automat ion India Pvt. Ltd.", "Autonics Automation India Pvt Ltd,"];
    expect(new Set(names.map(supplierKey))).toEqual(new Set(["autonicsautomationindia"]));
    expect(supplierKey("Acme Switchgear LLP")).not.toBe(supplierKey("Acme Controls LLP"));
    expect(supplierKey("Ltd")).toBe("ltd");
    expect(supplierKey("")).toBe("unknown");
  });
  it("makes a monogram for companies without a logo", () => {
    expect(monogram("Autonics Automation India Pvt. Ltd.")).toBe("AA");
    expect(monogram("AVINYA ENGINEERS Pvt. Ltd.")).toBe("AE");
    expect(monogram("Keyence")).toBe("KE");
  });
  it("accepts a website in any common form and nothing else", () => {
    expect(websiteDomain("https://www.autonics.com/in/")).toBe("autonics.com");
    expect(websiteDomain("avinyaengineers.com")).toBe("avinyaengineers.com");
    expect(websiteDomain("WWW.Example.co.in")).toBe("example.co.in");
    for (const bad of ["", "not a site", "localhost", "http://192.168.1.4", "javascript:alert(1)", "a.b"]) expect(websiteDomain(bad)).toBeNull();
  });
});

describe("matching a label to an invoice line", () => {
  it("picks the line from any code on the label when the product code was misread", () => {
    const lines = [
      { id: "a", productCode: "E2B 2076A", description: "E2B-S08KN04-WP-C1 2M OMI PROXIMITY SENSOR" },
      { id: "b", productCode: "NX-PF0630", description: "POWER SUPPLY UNIT FOR NX SERIES" },
    ];
    // As a phone read the bag: 4 read as J in the model number, the item code read right.
    const text = "E2B 2076A\nTiption : E2B-S0BKNOJ-WP-C1 2M oMI\nthe product : PROXIMITY SENSOR";
    expect(lineForLabel(lines, "E2B-S0BKNOJ-WP-C1", text)).toBe("a");
    expect(lineForLabel(lines, "NX-PF0630", "")).toBe("b");
    expect(lineForLabel(lines, "", "nothing useful 12")).toBeNull();
    // Two lines printed on one label: the receiver chooses.
    expect(lineForLabel(lines, "", "E2B 2076A NX-PF0630")).toBeNull();
  });
  it("matches the maker's model number printed under the seller's item code", () => {
    const line = { productCode: "3G3M3231H", description: "3G3MX2-A4007-V2" };
    expect(compareLine(line, "3G3MX2-A4007-V2")).toBe("exact");
    expect(compareLine(line, "3G3M3231H")).toBe("exact");
    expect(compareLine(line, "3G3MX2-A4040-V2")).toBe("different");
    expect(compareLine({ productCode: "E2B 2076A", description: "E2B-S08KN04-WP-C1 2M OMI" }, "E2B-S08KN04-WP-C1 2M")).toBe("exact");
  });
});
