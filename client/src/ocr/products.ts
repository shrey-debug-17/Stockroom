import type { Procedures } from "../api-contract";
import { looseCode } from "../rules/lines";
import { best, boxesSeen, countLabels, shapesHoldCodes } from "./boxCount";
import { countItems } from "./counter";
import { MODE, recognise } from "./engine";
import { focusMap, subjectArea } from "./focus";
import { clean, crop, openImage, straighten, turn, type Region } from "./image";
import { findLabels, type LabelRect } from "./labelFinder";
import type { Word } from "./locate";
import { hideCodes, isSideways } from "./printedCodes";
import { codeReader, inArea, onPage, productArea, QUARTERS, WHOLE, type CodeSpot } from "./read";

/** What the phone read on a photo of goods going out. The server tells which products on the bill they are. */
export type GoodsRead = Omit<Procedures["bills.readPhoto"]["input"], "id" | "photoId">;

/** A product on the bill: its folded codes, the numbers its barcodes are known to hold, and how many are left to send. */
export interface Wanted {
  codes: string[];
  numbers: string[];
  left: number;
}

/** Without these letters, print next to a logo or a border isn't taken for "€", "®" or small letters. */
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/. ";
/** The labels are read together, as one sheet. Those that no product was found on are read again, in other ways. */
const PASSES = [
  { mode: MODE.sparse, size: 800, letters: "" },
  { mode: MODE.block, size: 1000, letters: LETTERS },
  { mode: MODE.block, size: 800, letters: LETTERS },
] as const;
/** What stickers next to a label say. */
const STICKER = /\b(?:not for (?:retail )?sale|retail sale|fragile|handle with care|this (?:side|way) up|keep dry|do not (?:drop|stack|accept))\b/i;
/** Labels on one sheet at most: a phone has little memory for pictures. */
const PER_SHEET = 12;

interface Label {
  shape: LabelRect;
  /** What the barcodes on it hold, and the product numbers in them. */
  codes: string[];
  numbers: string[];
  /** Quarter turns that bring it upright. Known when a barcode on it was read, which shows the way it faces. */
  turns: number;
  sureOfTurns: boolean;
  text: string;
  /** Letters and digits that were read well. */
  clear: number;
  reads: number;
}

/** Lets the screen answer taps between two long steps. */
const pause = () => new Promise((resolve) => setTimeout(resolve));

/** A label's part of the photo, with a margin around it as a share of its size. */
const regionOf = ({ x, y, w, h }: LabelRect, margin = 0): Region => ({
  left: Math.max(0, x - margin * w),
  top: Math.max(0, y - margin * h),
  right: Math.min(1, x + w * (1 + margin)),
  bottom: Math.min(1, y + h * (1 + margin)),
});

export async function readGoods(blob: Blob, wanted: Wanted[], onStep: (step: string) => void): Promise<GoodsRead> {
  onStep("Looking for labels");
  const image = await openImage(blob);
  const items = countItems(image); // on a thread of its own, while the labels are read
  const small = crop(image, WHOLE, 900);
  const pixels = small.getContext("2d")!.getImageData(0, 0, small.width, small.height).data;
  const first = findLabels(pixels, small.width, small.height);
  await pause();
  const shapes = bothSizes(first, image);
  await pause();
  const subject = subjectArea(focusMap(pixels, small.width, small.height));
  const area = productArea(subject, shapes);
  const { spots, look } = await codesOn(image, shapes, area);

  let labels = shapes.map((shape): Label => {
    const inside = spots.filter((s) => holds(shape, s.x / image.width, s.y / image.height));
    const codes = [...new Set(inside.map((s) => s.text))];
    const faces = commonest(inside.map((s) => quarterTurns(s.angle - (shape.angle ?? 0))));
    return { shape, codes, numbers: productNumbers(codes), turns: faces ?? 0, sureOfTurns: faces !== null, text: "", clear: 0, reads: 0 };
  });
  const facing = commonest(spots.map((s) => quarterTurns(s.angle)));
  const knownBy = (l: Label, w: Wanted) => l.numbers.some((n) => w.numbers.includes(n));
  /** Read so well that a code of the bill would have been seen: it is something else. */
  const isLegible = (l: Label) => l.clear >= 30;
  // A label known by its barcode is still read once, for the quantity printed on it.
  const isRead = (l: Label) => wanted.some((w) => names(l.text, w.codes) || (l.reads > 0 && knownBy(l, w)));

  for (const [round, pass] of PASSES.entries()) {
    // Boxes with the same product number hold the same product: reading one of them is enough. When the
    // largest can't be read, a few more are tried.
    const told = new Set(labels.filter(isRead).flatMap((l) => l.numbers));
    const open: Label[] = [];
    for (const l of [...labels].sort((a, b) => b.shape.w * b.shape.h - a.shape.w * a.shape.h)) {
      if (isRead(l) || (round === 2 && isLegible(l)) || l.numbers.some((n) => told.has(n) || open.filter((o) => o.numbers.includes(n)).length > 2 * round)) continue;
      open.push(l);
    }
    for (let i = 0; i < open.length; i += PER_SHEET) {
      onStep(open.length > 1 ? `Reading ${open.length} labels` : "Reading the label");
      await readSheet(image, open.slice(i, i + PER_SHEET), pass, facing);
    }
  }
  // "Not for retail sale", "Fragile": a sticker of words is not a box. And where barcodes were read, but
  // none on any of the shapes, those without a code of the bill are cartons behind a close-up, or shine on a bag.
  const elsewhere = !shapesHoldCodes(shapes, spots, image.width, image.height);
  labels = labels.filter((l) => isRead(l) || (!elsewhere && (l.codes.length > 0 || !STICKER.test(l.text))));

  // Boxes whose label wasn't found by its shape are looked for in the whole photo, when the bill has more.
  const told = new Map(labels.filter(isRead).flatMap((l) => l.numbers.map((n) => [n, wanted.find((w) => names(l.text, w.codes) || knownBy(l, w))!])));
  const count = (w: Wanted) => labels.filter((l) => names(l.text, w.codes) || knownBy(l, w) || l.numbers.some((n) => told.get(n) === w)).length;
  const some = labels.some(isRead);
  // On a close-up of one product its code is printed on more than one sticker, which are one box.
  const closeUpOfOne = subject !== null && shapes.length < 2;
  // An unread label can be the missing box.
  const missing = () => wanted.some((w) => count(w) > 0 && count(w) + extra(w) + labels.filter((l) => !isRead(l) && !l.numbers.some((n) => told.has(n))).length < w.left);
  const extra = (w: Wanted) => outside.filter((o) => names(o.text, w.codes) || productNumbers(o.codes).some((n) => w.numbers.includes(n) || told.get(n) === w)).length;
  // A barcode with a number that says nothing yet is on a box of its own.
  const unknown = () => outside.some((o) => !names(o.text, wanted.flatMap((w) => w.codes)) && !productNumbers(o.codes).some((n) => told.has(n) || wanted.some((w) => w.numbers.includes(n))));
  let outside = closeUpOfOne ? [] : outsideLabels([], labels, wanted, spots, image, false);
  if (some && !closeUpOfOne && missing() && spots.length > 0) {
    for (const quarter of QUARTERS) spots.push(...(await look(quarter, 2)));
    outside = outsideLabels([], labels, wanted, spots, image, false);
  }

  let text = "";
  const others = labels.length > 1 && labels.every(isLegible);
  if (some ? !closeUpOfOne && (missing() || unknown()) : !others) {
    onStep("Reading the whole photo");
    const turns = facing ?? commonest(labels.map((l) => l.turns)) ?? 0;
    const prepared = hideCodes(turn(clean(crop(image, area, some ? 3200 : 2600)), turns));
    const codes = wanted.flatMap((w) => w.codes);
    const lines: Word[][] = [];
    for (const mode of some ? [MODE.sparse] : [MODE.auto, MODE.sparse]) {
      if (names(text, codes)) break;
      const read = await recognise(prepared, mode);
      text += `${read.text}\n`;
      lines.push(...onPage(read.lines.map((l) => ({ ...l, words: l.words.map((w) => ({ ...w, ...turnedBack(w, turns) })) })), area, 1));
    }
    for (const l of labels) {
      if (isRead(l)) continue;
      const inside = lines.map((line) => line.filter((w) => holds(l.shape, w.x + w.w / 2, w.y + w.h / 2)).map((w) => w.text).join(" ")).filter(Boolean);
      l.text = [l.text, ...inside].join("\n");
    }
    outside = closeUpOfOne && labels.length > 0 ? [] : outsideLabels(lines, labels, wanted, spots, image, closeUpOfOne);
  }

  const all = [...labels.map((l) => ({ text: l.text.slice(0, 20_000), codes: l.codes })), ...outside].slice(0, 100);
  return {
    text: [text, ...all.map((l) => l.text)].join("\n").slice(0, 100_000),
    labels: all,
    codes: [...new Set(spots.map((s) => s.text))].slice(0, 500),
    boxesSeen: best(await items, countLabels(spots), boxesSeen(labels.map((l) => l.shape), countLabels(spots), all.length), closeUpOfOne),
  };
}

/**
 * Labels are looked for at a second size too. White boxes stacked close together run into one patch on
 * the smaller picture, and faint labels break up on the larger. The size that shows more of them is
 * taken, and those only the other one shows are added.
 */
function bothSizes(first: LabelRect[], image: HTMLCanvasElement): LabelRect[] {
  const larger = crop(image, WHOLE, 1100);
  const second = findLabels(larger.getContext("2d")!.getImageData(0, 0, larger.width, larger.height).data, larger.width, larger.height);
  const [most, rest] = second.length > first.length ? [second, first] : [first, second];
  const sizes = most.map((r) => r.w * r.h).sort((a, b) => a - b);
  const typical = sizes[Math.floor(sizes.length / 2)] ?? 0;
  const apart = (a: LabelRect, b: LabelRect) => Math.min(a.x + a.w, b.x + b.w) <= Math.max(a.x, b.x) || Math.min(a.y + a.h, b.y + b.h) <= Math.max(a.y, b.y);
  return [...most, ...rest.filter((r) => r.w * r.h > 0.6 * typical && r.w * r.h < 1.7 * typical && most.every((m) => apart(m, r)))];
}

/** Reads the barcodes: on each label by itself, much closer than on the whole photo, or all over it when there are none. */
async function codesOn(image: HTMLCanvasElement, shapes: LabelRect[], area: Region) {
  try {
    const reader = await codeReader(image);
    const look = async (region: Region, zoom: number) => (await reader(region, zoom)).filter((s) => inArea(s, area, image));
    const spots = await look(WHOLE, 1);
    for (const shape of shapes) {
      for (const cleaned of [false, true]) {
        if (spots.some((s) => holds(shape, s.x / image.width, s.y / image.height) && productNumbers([s.text]).length > 0)) break;
        await pause();
        spots.push(...(await reader(regionOf(shape), cleaned ? 3 : 2, cleaned)));
      }
    }
    if (shapes.length < 2) {
      for (const zoom of [1, 2]) if (countLabels(spots) < 2) for (const quarter of QUARTERS) spots.push(...(await look(quarter, zoom)));
    }
    return { spots, look };
  } catch (error) {
    // The labels are still worth reading without the codes.
    console.error("Barcode reading failed", error);
    return { spots: [], look: async () => [] };
  }
}

/** Reads labels as one sheet, below each other, each upright and with its barcodes hidden. */
async function readSheet(image: HTMLCanvasElement, labels: Label[], pass: (typeof PASSES)[number], facing: number | null): Promise<void> {
  const cuts: HTMLCanvasElement[] = [];
  for (const l of labels) {
    await pause();
    const label = straighten(clean(crop(image, regionOf(l.shape, 0.04), pass.size)), -(l.shape.angle ?? 0));
    if (!l.sureOfTurns && l.reads === 0) {
      // The labels on a stack mostly face alike.
      l.turns = isSideways(label) ? 1 : 0;
      if (facing !== null && facing % 2 === l.turns) l.turns = facing;
    }
    cuts.push(hideCodes(turn(label, l.turns)));
  }
  const gap = 60;
  const sheet = document.createElement("canvas");
  sheet.width = Math.max(...cuts.map((c) => c.width)) + 2 * gap;
  sheet.height = cuts.reduce((y, c) => y + c.height + gap, gap);
  const context = sheet.getContext("2d", { willReadFrequently: true })!;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, sheet.width, sheet.height);
  let y = gap;
  const places = cuts.map((c) => {
    context.drawImage(c, gap, y);
    const place = { top: y / sheet.height, bottom: (y + c.height) / sheet.height };
    y += c.height + gap;
    c.width = 0;
    return place;
  });
  const read = await recognise(sheet, pass.mode, pass.letters);
  sheet.width = 0;

  labels.forEach((l, i) => {
    const lines = read.lines.filter((line) => (line.top + line.bottom) / 2 >= places[i]!.top && (line.top + line.bottom) / 2 <= places[i]!.bottom);
    const clear = lines
      .flatMap((line) => line.words)
      .filter((w) => w.confidence >= 70)
      .map((w) => w.text.replace(/[^A-Za-z0-9]/g, "").length)
      .filter((n) => n >= 3)
      .reduce((a, b) => a + b, 0);
    l.text = [l.text, ...lines.map((line) => line.text.trim())].filter(Boolean).join("\n");
    l.clear = Math.max(l.clear, clear);
    l.reads++;
    // Hardly a word on it: it is upside down, or else on its side.
    if (!l.sureOfTurns && clear < 6 && l.clear === clear) l.turns = (l.turns + (l.reads === 1 ? 2 : 1)) % 4;
  });
}

const holds = (r: LabelRect, x: number, y: number) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;

/** A letter and the digit it looks like, both read where one of them is printed: "ES5CC" for "E5CC". */
const undoubled = (text: string) => text.replace(/S5|5S/gi, "5").replace(/O0|0O/gi, "0").replace(/[IL]1|1[IL]/gi, "1").replace(/Z2|2Z/gi, "2").replace(/B8|8B/gi, "8").replace(/G6|6G/gi, "6");

const names = (text: string, codes: string[]) => {
  const read = [looseCode(text), looseCode(undoubled(text))];
  return codes.some((c) => read.some((r) => r.includes(c)));
};

/** Quarter turns that undo a turn of so many degrees clockwise. */
const quarterTurns = (degrees: number) => (((-Math.round(degrees / 90) % 4) + 4) % 4);

function commonest(values: number[]): number | null {
  const count = (v: number) => values.filter((o) => o === v).length;
  return values.length === 0 ? null : values.reduce((a, b) => (count(b) > count(a) ? b : a));
}

/** A word read on a picture that was turned clockwise, placed on the picture before the turn. */
function turnedBack({ left, top, right, bottom }: Region, turns: number): Region {
  let box = { left, top, right, bottom };
  for (let i = 0; i < turns; i++) box = { left: box.top, top: 1 - box.right, right: box.bottom, bottom: 1 - box.left };
  return box;
}

/** The product numbers (EAN, UPC) that barcodes hold, told by their check digit, as on the server. */
export function productNumbers(codes: string[]): string[] {
  const out = new Set<string>();
  for (const code of codes) {
    for (const [digits] of code.matchAll(/(?<!\d)\d{12,14}(?!\d)/g)) {
      const sum = [...digits.slice(0, -1)].reverse().reduce((t, d, i) => t + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
      if ((10 - (sum % 10)) % 10 === Number(digits.at(-1))) out.add(digits.replace(/^0+/, ""));
    }
  }
  return [...out];
}

/**
 * Boxes whose label was not found by its shape, such as a bag or a bare product: where a code of the
 * bill is printed, or a barcode with a product number is. The two on one label are one box.
 */
function outsideLabels(lines: Word[][], labels: Label[], wanted: Wanted[], spots: CodeSpot[], image: HTMLCanvasElement, onlyOne: boolean): { text: string; codes: string[] }[] {
  const codes = wanted.flatMap((w) => w.codes);
  const free = (x: number, y: number) => !labels.some((l) => holds(l.shape, x, y));
  const printed: { code: string; x: number; y: number; h: number; text: string }[] = [];
  for (const line of lines) {
    const words = line.filter((w) => free(w.x + w.w / 2, w.y + w.h / 2));
    const text = words.map((w) => w.text).join(" ");
    const code = codes.filter((c) => names(text, [c])).sort((a, b) => b.length - a.length)[0];
    if (!code) continue;
    const at = { x: words[0]!.x, y: words[0]!.y, h: Math.max(...words.map((w) => w.h)) };
    // Only a part of a label may have been found by its shape: what stands next to that part is on it.
    const partOf = labels.find((l) => {
      const { x, y, w, h } = l.shape;
      const [across, down] = l.turns % 2 ? [0.1, 0.6] : [0.6, 0.1];
      return holds({ x: x - across * w, y: y - down * h, w: w * (1 + 2 * across), h: h * (1 + 2 * down) }, at.x, at.y + at.h / 2);
    });
    if (partOf) {
      if (!names(partOf.text, [code])) partOf.text += `\n${text}`;
      continue;
    }
    const same = printed.some((o) => o.code === code && (onlyOne || (Math.abs(o.y - at.y) < 8 * Math.max(o.h, at.h) && Math.abs(o.x - at.x) < 0.25)));
    if (!same) printed.push({ code, ...at, text });
  }
  if (onlyOne) return printed.map((p) => ({ text: p.text, codes: [] }));

  // The kind of barcode that is there most often: a label can carry an EAN and a QR code. In pixels.
  const numbered = spots.filter((s) => free(s.x / image.width, s.y / image.height) && productNumbers([s.text]).length > 0);
  const kinds = [...new Set(numbered.map((s) => s.format))].map((format) => {
    const kept: CodeSpot[] = [];
    for (const s of numbered) if (s.format === format && !kept.some((k) => Math.hypot(k.x - s.x, k.y - s.y) < Math.max(k.size, s.size) * 0.6)) kept.push(s);
    return kept;
  });
  const bars = kinds.reduce((a, b) => (b.length > a.length ? b : a), []);
  const pairs = printed.flatMap((p) => bars.map((b) => ({ p, b, far: Math.hypot(p.x * image.width - b.x, p.y * image.height - b.y) / b.size }))).sort((a, b) => a.far - b.far);
  const [withBars, withPrint] = [new Map<object, string>(), new Set<object>()];
  for (const { p, b, far } of pairs) {
    if (far > 6 || withBars.has(p) || withPrint.has(b)) continue;
    withBars.set(p, b.text);
    withPrint.add(b);
  }
  return [...printed.map((p) => ({ text: p.text, codes: withBars.has(p) ? [withBars.get(p)!] : [] })), ...bars.filter((b) => !withPrint.has(b)).map((b) => ({ text: "", codes: [b.text] }))];
}
