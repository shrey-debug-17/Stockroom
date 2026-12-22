import { describe, expect, it } from "vitest";
import { bendOf, dropAt } from "../../client/src/live/flat";
import { Follower, type Grey } from "../../client/src/live/follow";
import { agree, at, back, fit, chain, type Pair, type Plane } from "../../client/src/live/plane";
import { check, link, settle, tableIn, vote, worth, type Found, type Look, type Pass } from "../../client/src/live/words";
import type { Word } from "../../client/src/ocr/locate";

/** One line of print: each letter is 0.01 wide. A number after "@" is how sure the reader was. */
function line(x: number, y: number, text: string, lean = 0): Word[] {
  let left = x;
  return text.split(" ").map((t) => {
    const [word, sure] = t.split("@") as [string, string | undefined];
    const w = { text: word, page: 1, x: left, y: y + (left - x) * lean, w: word.length * 0.01, h: 0.012, confidence: Number(sure ?? 90) };
    left += w.w + 0.01;
    return w;
  });
}
let shots = 0;
const look = (pass: Pass, ...words: Word[][]): Look => ({ pass, shot: ++shots, words, lines: words.map((l) => `${l.map((w) => w.text).join("  ")}\n`) });

describe("plane", () => {
  const tilted: Plane = [0.9, 0.1, 30, -0.08, 0.95, 12, 0.0001, 0.00005, 1];
  const pairs = [[10, 10], [200, 30], [180, 300], [20, 280], [100, 150], [60, 90], [150, 210], [120, 40], [40, 200], [190, 160], [90, 260], [70, 20]].map(([x, y]): Pair => [x!, y!, ...at(tilted, x!, y!)]);

  it("undoes itself", () => {
    const [x, y] = at(chain(back(tilted), tilted), 77, 133);
    expect(x).toBeCloseTo(77);
    expect(y).toBeCloseTo(133);
  });
  it("finds a tilted view again from matching points", () => {
    const [x, y] = at(fit(pairs, true)!, 77, 133);
    expect([x, y]).toEqual(at(tilted, 77, 133).map((v) => expect.closeTo(v, 3)));
  });
  it("leaves out points that were matched wrongly", () => {
    const wrong: Pair[] = [[50, 50, 300, 10], [120, 220, 5, 5], [30, 140, 250, 250]];
    const found = agree([...pairs, ...wrong], 1, 6)!;
    expect(found.kept).toHaveLength(pairs.length);
    expect(at(found.plane, 77, 133)[0]).toBeCloseTo(at(tilted, 77, 133)[0], 1);
  });
});

describe("following the paper", () => {
  /** A page of print-like marks, drawn as seen through a matrix. */
  const page = (x: number, y: number) => {
    const [c, r] = [Math.floor(x / 5), Math.floor(y / 7)];
    const mark = ((c * 73856093) ^ (r * 19349663)) >>> 0;
    return y % 7 < 4 && mark % 5 < 3 ? 40 + (mark % 60) : 220;
  };
  const seen = (m: Plane): Grey => {
    const [width, height] = [200, 300];
    const data = new Uint8Array(width * height);
    const inverse = back(m);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = page(...(at(inverse, x, y).map((v) => Math.abs(v)) as [number, number]));
    return { data, width, height };
  };

  it("keeps its place through shifts, turns and moving closer", () => {
    const follower = new Follower(seen([1, 0, 0, 0, 1, 0, 0, 0, 1]));
    let view: Plane = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    for (let i = 0; i < 12; i++) {
      const turn = 0.006;
      view = chain([1.012 * Math.cos(turn), -Math.sin(turn), 3, Math.sin(turn), 1.012 * Math.cos(turn), -4, 0, 0, 1], view);
      const step = follower.add(seen(view));
      expect(step.held).toBe(true);
      const [x, y] = at(step.plane, 100, 150);
      const [tx, ty] = at(view, 100, 150);
      expect(Math.hypot(x - tx, y - ty)).toBeLessThan(1.5);
    }
  });
  it("says so when the paper is gone", () => {
    const follower = new Follower(seen([1, 0, 0, 0, 1, 0, 0, 0, 1]));
    expect(follower.add({ data: new Uint8Array(200 * 300).fill(90), width: 200, height: 300 }).held).toBe(false);
  });
});

describe("a folded page", () => {
  it("levels lines that climb after the fold, and leaves a flat page alone", () => {
    const folded = Array.from({ length: 12 }, (_, i) => [...line(0.05, 0.05 + i * 0.07, "plain words here and more words"), ...line(0.52, 0.05 + i * 0.07, "then another run up here", -0.08)]);
    const bend = bendOf(folded, 1.4)!;
    // The print near the right edge really sits higher than the level line drawn through the middle.
    expect(dropAt(bend, 0.9, 0.7, 1.4)).toBeLessThan(-0.02);
    expect(Math.abs(dropAt(bend, 0.3, 0.7, 1.4))).toBeLessThan(0.008);
    const flat = bendOf(folded.map((l) => l.map((w) => ({ ...w, y: l[0]!.y }))), 1.4)!;
    expect(Math.abs(dropAt(flat, 0.9, 0.7, 1.4))).toBeLessThan(0.002);
  });
});

describe("several readings of one page", () => {
  it("finds a view's place from the words in it", () => {
    const words = Array.from({ length: 10 }, (_, i) => line(0.1 + (i % 3) * 0.2, 0.05 + i * 0.08, `WORD${i}A${i * 7}`));
    const shifted = words.map((l) => l.map((w) => ({ ...w, x: w.x * 0.8 + 0.1, y: w.y * 0.8 + 0.05 })));
    const found = link(shifted, words, 1, 1, 0.01)!;
    const [x] = at(found.plane, 0.5, 0.5);
    expect(x).toBeCloseTo(0.5, 1);
    expect(link(words.slice(0, 4), words, 1, 1, 0.01)).toBeNull();
  });
  it("outvotes a slip, and a blurred reading can't undo a clear one", () => {
    const one = look("header", line(0.1, 0.1, "No PX-41O0@55"));
    const two = look("close", line(0.13, 0.1, "PX-4100@88"));
    const three = look("close", line(0.13, 0.1, "PX-4100@80"));
    const blurred = look("close", line(0.13, 0.1, "FX-AIOO@20"));
    expect(settle(one, [one, two, three, blurred])).toBe("No  PX-4100\n");
  });
  it("joins a code that one picture split in two", () => {
    const split = look("rows", [...line(0.1, 0.3, "PFX@40"), { ...line(0.132, 0.3, "E6400@50")[0]! }]);
    const whole = [look("close", line(0.1, 0.3, "PQXE6400@90")), look("close", line(0.1, 0.3, "PQXE6400@85"))];
    expect(settle(split, [split, ...whole])).toBe("PQXE6400\n");
  });
  it("joins the pieces of a slanted code even when every picture cut it up", () => {
    const pieces = () => [...line(0.1, 0.3, "PQXE"), { ...line(0.142, 0.3, "T6400")[0]! }];
    const looks = [look("rows", pieces()), look("close", pieces())];
    expect(settle(looks[0]!, looks)).toBe("PQXET6400\n");
    expect(vote("T6400", { x: 0.142, y: 0.3, w: 0.05, h: 0.012 }, 1, looks).forIt).toBe(0);
  });
  it("counts how many readings agree at one spot", () => {
    const looks = [look("whole", line(0.1, 0.3, "AB-1234")), look("header", line(0.1, 0.3, "AB-1234")), look("close", line(0.1, 0.3, "AB-1284")), look("close", line(0.1, 0.6, "AB-1284"))];
    expect(vote("AB-1284", { x: 0.1, y: 0.3, w: 0.07, h: 0.012 }, 1, looks)).toMatchObject({ best: "AB1234", raw: "AB-1234", forIt: 2, against: 1 });
  });
  it("finds the order table under a heading row split by a fold, not the tax summary", () => {
    const looks = [look("whole", line(0.1, 0.5, "Descnption of Goods"), line(0.6, 0.507, "HSNSAC Quantity Rate"), line(0.4, 0.8, "Taxable"), line(0.5, 0.82, "Rate Amount Rate Amount"))];
    const table = tableIn(looks, 1, (w) => w.y, { left: 0, right: 1, top: 0, bottom: 1.2 })!;
    expect(table.top).toBeCloseTo(0.478);
    expect(table.bottom).toBeCloseTo(0.795);
    expect(tableIn([look("whole", line(0.5, 0.82, "Rate Amount"))], 1, (w) => w.y, { left: 0, right: 1, top: 0, bottom: 1.2 })).toBeNull();
  });
});

describe("checking an answer", () => {
  const found: Found = { supplier: "Example Controls", invoiceNumber: "EX-8841", invoiceDate: "2026-12-17", lines: [{ productCode: "PX-4100", description: "Panel", orderedQty: 5, serials: [] }], total: null };
  const page = [line(0.1, 0.1, "Example Controls"), line(0.6, 0.1, "EX-8841"), line(0.8, 0.1, "17-Dec-26"), line(0.6, 0.4, "Quantity"), line(0.1, 0.43, "Panel"), line(0.6, 0.43, "5.00"), line(0.1, 0.45, "PX-4100")];

  it("is sure only of what several pictures show", () => {
    const once = check(found, [look("whole", ...page)]);
    expect([...once.sure]).toEqual([]);
    expect(once.doubts.length).toBeGreaterThan(2);
    const twice = check(found, [look("whole", ...page), look("header", ...page), look("close", ...page)]);
    expect([...twice.sure].sort()).toEqual(["date", "lines", "number", "supplier"]);
    expect(twice.doubts).toEqual([]);
  });
  it("counts two readings of one picture as one opinion", () => {
    const first = look("whole", ...page);
    expect([...check(found, [first, { ...look("header", ...page), shot: first.shot }]).sure]).toEqual([]);
  });
  it("names the spelling to use when readings agree against the answer", () => {
    const wrong = { ...found, invoiceNumber: "EX-8B41" };
    expect(check(wrong, [look("whole", ...page), look("header", ...page)]).fixes).toEqual([{ from: "EX-8B41", to: "EX-8841" }]);
  });
  it("looks beside the label when the number can't be made out", () => {
    const blank = { ...found, invoiceNumber: "" };
    const checked = check(blank, [look("whole", line(0.6, 0.08, "Invoice No."), ...page)]);
    expect(checked.missing.has("number")).toBe(true);
    expect(checked.doubts.some((d) => Math.abs(d.rect.x - 0.6) < 0.001 && d.rect.y < 0.1)).toBe(true);
  });
  it("lets the invoice's own total prove the quantities, or show that a row is missing", () => {
    // The quantity was seen once only, everything else twice.
    const blurred = page.map((l) => l.filter((w) => w.text !== "5.00"));
    const looks = [look("whole", ...page), look("header", ...blurred), look("close", ...blurred)];
    expect(check(found, looks).sure.has("lines")).toBe(false);
    expect(check({ ...found, total: 5 }, looks).sure.has("lines")).toBe(true);
    const seen = [look("whole", ...page), look("header", ...page), look("close", ...page)];
    expect(check({ ...found, total: 5 }, seen).sure.has("lines")).toBe(true);
    expect(check({ ...found, total: 12 }, seen).sure.has("lines")).toBe(false);
  });
  it("doesn't trade a whole invoice number or supplier for a scrap of one", () => {
    const full = { ...found, supplier: "Example Technologies Pvt. Ltd.", invoiceNumber: "PX-T1234/26-27" };
    expect(worth(full)).toBeGreaterThan(worth({ ...full, invoiceNumber: "5QF17" }));
    expect(worth(full)).toBeGreaterThan(worth({ ...full, supplier: "I Technologies Pvt. Ltd." }));
    expect(worth({ ...full, invoiceNumber: "260000009" })).toBe(worth(full));
  });
  it("ranks an answer with complete lines above one with scraps", () => {
    expect(worth(found)).toBeGreaterThan(worth({ ...found, lines: [{ ...found.lines[0]!, orderedQty: null }, { ...found.lines[0]!, orderedQty: null }] }));
  });
});
