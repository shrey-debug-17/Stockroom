import { describe, expect, it } from "vitest";
import { best, boxesSeen, countCodeMentions, countLabels, onPhoto, shapesHoldCodes, type Spot } from "../../client/src/ocr/boxCount";
import { closer, closeViews, fitted, inRows, itemsIn, maybePallet, onceEach, SIDE, upFront, type Item } from "../../client/src/ocr/detections";
import { focusMap, subjectArea } from "../../client/src/ocr/focus";
import { findLabels } from "../../client/src/ocr/labelFinder";
import { findPrintedCodes, runsSideways } from "../../client/src/ocr/printedCodes";
import { productNumbers } from "../../client/src/ocr/products";

/** The phone counts boxes from a photo before anything is sent, so these stay in TypeScript. */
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
});

describe("barcodes on a label of goods going out", () => {
  const [width, height] = [800, 220];
  /** A label as pixels: 1 where there is print. */
  const label = (...marks: ((x: number, y: number) => boolean)[]) =>
    Uint8Array.from({ length: width * height }, (_, i) => (marks.some((m) => m(i % width, Math.floor(i / width))) ? 1 : 0));
  const inside = (l: number, t: number, w: number, h: number, mark: (x: number, y: number) => boolean) => (x: number, y: number) =>
    x >= l && x < l + w && y >= t && y < t + h && mark(x - l, y - t);
  /** Bars and spaces of uneven widths, side by side. */
  const widths = Array.from({ length: 120 }, (_, i) => 2 + ((i * 7) % 5));
  const edges = widths.reduce<number[]>((e, w) => [...e, e.at(-1)! + w], [0]);
  const bars = (x: number) => edges.findIndex((e) => e > x) % 2 === 1;
  /** Small squares, dark and light at random but always the same. */
  const squares = (x: number, y: number) => {
    const mix = Math.floor(x / 4) * 374761393 + Math.floor(y / 4) * 668265263;
    const more = Math.imul(mix ^ (mix >>> 13), 1274126177);
    return ((more ^ (more >>> 16)) & 1) === 0;
  };
  /** Letters of a height, each with two upright strokes and a bar across the middle. */
  const letters = (size: number) => (x: number, y: number) => {
    const at = x % (size * 0.75);
    return at < size * 0.13 || (at > size * 0.42 && at < size * 0.55) || (at < size * 0.5 && Math.abs(y - size / 2) < size * 0.07);
  };
  const lines = [inside(20, 20, 260, 24, letters(24)), inside(20, 52, 220, 12, letters(12)), inside(20, 72, 220, 12, letters(12)), inside(20, 100, 200, 20, letters(20))];

  it("finds a barcode and a QR code next to print, and nothing else", () => {
    const found = findPrintedCodes(label(...lines, inside(330, 20, 100, 100, squares), inside(500, 20, 240, 90, bars)), width, height).sort((a, b) => a.x - b.x);
    expect(found.length).toBeGreaterThanOrEqual(1);
    const covered = (x: number, y: number) => found.some((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h);
    for (const [x, y] of [[350, 40], [380, 70], [420, 100], [520, 30], [620, 60], [730, 100]] as const) expect(covered(x, y)).toBe(true);
    for (const [x, y] of [[30, 30], [270, 30], [230, 110], [600, 150]] as const) expect(covered(x, y)).toBe(false);
  });
  it("doesn't take large letters for a code", () => {
    expect(findPrintedCodes(label(inside(20, 30, 700, 50, letters(50)), inside(20, 110, 700, 70, letters(70))), width, height)).toEqual([]);
  });
  it("tells print that runs up the picture", () => {
    const upright = label(...lines, inside(500, 20, 240, 90, bars));
    expect(runsSideways(upright, width, height)).toBe(false);
    const turned = Uint8Array.from({ length: width * height }, (_, i) => upright[(i % height) * width + Math.floor(i / height)]!);
    expect(runsSideways(turned, height, width)).toBe(true);
  });
  it("reads product numbers as the server does", () => {
    expect(productNumbers(["4006381333931", "(01)04006381333931(21)ABC", "5901234123457 04826K        26080412000266023"])).toEqual(["4006381333931", "5901234123457"]);
    expect(productNumbers(["4006381333932", "26080412000266023", "SN 012824161", ""])).toEqual([]);
  });
});

describe("counting with the trained model", () => {
  /** The model's answer for these boxes (centre x, y, width, height in its square, how sure), among empty places. */
  const answer = (...boxes: [number, number, number, number, number][]) => {
    const places = 8400;
    const out = new Float32Array(5 * places);
    boxes.forEach((b, i) => b.forEach((v, row) => (out[row * places + 7 * i] = v)));
    return out;
  };
  const WHOLE = { x: 0, y: 0, w: 1200, h: 1600 };

  it("fits a photo in the middle of the square, whichever way it is held", () => {
    expect(fitted(1200, 1600)).toEqual({ scale: 0.4, left: 80, top: 0 });
    expect(fitted(1600, 1200)).toEqual({ scale: 0.4, left: 0, top: 80 });
    expect(fitted(SIDE, SIDE)).toEqual({ scale: 1, left: 0, top: 0 });
  });
  it("gives each item once, as shares of the photo, and leaves out what it isn't sure of", () => {
    const seen = itemsIn(answer([200, 160, 96, 64, 0.8], [203, 162, 96, 64, 0.9], [440, 480, 48, 32, 0.7], [300, 300, 50, 50, 0.1]), WHOLE, 1200, 1600);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.x).toBeCloseTo((203 - 48 - 80) / 480, 5);
    expect(seen[0]!.y).toBeCloseTo((162 - 32) / 640, 5);
    expect(seen[1]!.w).toBeCloseTo(48 / 480, 5);
    expect(seen[1]!.h).toBeCloseTo(32 / 640, 5);
  });
  it("keeps items that only touch, and cuts off what lies outside the photo", () => {
    const [a, b] = itemsIn(answer([120, 100, 100, 60, 0.9], [120, 155, 100, 60, 0.8]), WHOLE, 1200, 1600);
    expect(b).toBeDefined();
    expect(a!.x).toBe(0); // its left edge is over the bar beside the photo
    expect(a!.w).toBeCloseTo(90 / 480, 5);
  });
  it("looks closer at a stack whose labels are tiny, and counts a label in two views once", () => {
    const views = closeViews(1200, 1600);
    expect(views).toHaveLength(12);
    for (let y = 0; y <= 1600; y += 50) for (let x = 0; x <= 1200; x += 50) expect(views.some((v) => x >= v.x && x <= v.x + v.w && y >= v.y && y <= v.y + v.h)).toBe(true);
    // One label at (600, 100), 40 x 24, in the middle of the photo: both top views show it whole.
    const [left, right] = [views[0]!, views[1]!];
    const seen = [left, right].flatMap((v) => itemsIn(answer([600 - v.x, 100, 40, 24, 0.9]), v, 1200, 1600));
    expect(seen).toHaveLength(2);
    expect(onceEach(seen)).toHaveLength(1);
    expect(seen[1]!.x).toBeCloseTo(580 / 1200, 5);
    // Cut by the edge of the first view, it is left to the second.
    expect(itemsIn(answer([630, 100, 40, 24, 0.9]), left, 1200, 1600)).toEqual([]);
  });
  it("takes the closer count only for a pallet, not for small things behind a product", () => {
    const some = (n: number, size: number, sure: number): Item[] => Array.from({ length: n }, (_, i) => ({ x: (i % 10) / 10, y: Math.floor(i / 10) / 10, w: size, h: size, sure }));
    const [product, labels] = [some(1, 0.4, 0.9), some(20, 0.03, 0.8)];
    expect(maybePallet(product, 1200, 1600)).toBe(false);
    expect(maybePallet([...product, ...some(4, 0.03, 0.2)], 1200, 1600)).toBe(true);
    expect(maybePallet([], 1200, 1600)).toBe(true);
    expect(closer(product, labels, 1200, 1600)).toEqual(labels);
    expect(closer([], labels, 1200, 1600)).toEqual(labels);
    expect(closer(product, [...product, ...some(4, 0.03, 0.8)], 1200, 1600)).toEqual(product);
    expect(closer(some(19, 0.03, 0.5), labels, 1200, 1600)).toHaveLength(19); // hardly more: the whole photo is seen better
  });
  it("leaves out the labels of other stock behind the goods", () => {
    const at = (size: number, sure: number): Item => ({ x: size, y: 0, w: size, h: size, sure });
    expect(upFront([at(0.4, 0.9), at(0.07, 0.7)], 1200, 1600)).toEqual([at(0.4, 0.9)]);
    expect(upFront([at(0.2, 0.9), at(0.21, 0.9), at(0.15, 0.7), at(0.05, 0.9)], 1200, 1600)).toHaveLength(3);
    expect(upFront([], 1200, 1600)).toEqual([]);
  });
  it("numbers the items row by row", () => {
    const at = (x: number, y: number): Item => ({ x, y, w: 0.2, h: 0.2, sure: 0.9 });
    expect(inRows([at(0.5, 0.52), at(0, 0.5), at(0.5, 0.1), at(0.25, 0.49), at(0, 0.12)])).toEqual([at(0, 0.12), at(0.5, 0.1), at(0, 0.5), at(0.25, 0.49), at(0.5, 0.52)]);
  });
  it("goes before the fixed rules, which count when the model sees nothing or couldn't look", () => {
    const at = (n: number) => Array.from({ length: n }, (_, i) => ({ x: i / 10, y: 0, w: 0.05, h: 0.05 }));
    const rules = boxesSeen(at(6), 0, 0);
    expect(best(at(4), 4, rules, false, 1)).toEqual({ count: 4, by: "model", spots: at(4), turns: 1 });
    expect(best(at(1), 1, rules)).toBeNull(); // one box, with stickers the rules took for more
    expect(best([], 0, rules)).toBe(rules);
    expect(best(null, 3, rules)).toBe(rules);
  });
  it("takes two stickers on one box in focus for one box", () => {
    const at = (n: number) => Array.from({ length: n }, (_, i) => ({ x: i / 10, y: 0, w: 0.05, h: 0.05 }));
    expect(best(at(2), 1, null, true)).toBeNull();
    expect(best(at(2), 2, null, true)).toMatchObject({ count: 2 }); // two boxes in a hand
    expect(best(at(6), 0, null, true)).toMatchObject({ count: 6 });
    expect(best(at(2), 1, null)).toMatchObject({ count: 2 });
  });
  it("lets the codes raise the model's count, on goods it hasn't learned", () => {
    const at = (n: number) => Array.from({ length: n }, (_, i) => ({ x: i / 10, y: 0, w: 0.05, h: 0.05 }));
    expect(best(at(2), 5, boxesSeen(at(9), 5, 0))).toEqual({ count: 5, by: "qr", spots: [], turns: 0 });
    expect(best(at(7), 5, boxesSeen(at(9), 5, 0))).toMatchObject({ count: 7, by: "model" });
  });
});
