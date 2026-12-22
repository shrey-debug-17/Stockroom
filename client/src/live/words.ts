import type { Procedures } from "../api-contract";
import { around, likeness, locate, type Finding, type Rect, type Word } from "../ocr/locate";
import type { Region } from "../ocr/image";
import { looseCode } from "../rules/lines";
import { agree, type Pair, type Plane } from "./plane";

/** What the server makes of the text so far. */
export type Found = Procedures["invoices.tryReading"]["output"];
/** "close" is a set of small pictures of single values that were still in doubt. */
export type Pass = "whole" | "header" | "rows" | "codes" | "close";
/** One reading of one part of a page. Words are placed as fractions of the page. */
export interface Look {
  pass: Pass;
  /** Which picture it was read from. Two readings of one picture can share its flaws, so they count as one opinion. */
  shot: number;
  /** Each line as printed, with its spacing, and the words on it. */
  lines: string[];
  words: Word[][];
}

/**
 * Where a view is on the page, from words that are in both. Used after the camera lost the paper,
 * and to take out the small error that following it builds up. Only words printed once are used.
 */
export function link(view: Word[][], page: Word[][], viewShape: number, pageShape: number, within: number): { plane: Plane; kept: Pair[] } | null {
  const once = (lines: Word[][]) => {
    const words = new Map<string, Word | null>();
    for (const w of lines.flat()) {
      const text = looseCode(w.text);
      if (text.length < 4) continue;
      const twin = words.get(text);
      // Two passes read the same word in the same place: that is still one word.
      const same = twin && Math.abs(twin.y - w.y) < w.h && Math.abs(twin.x - w.x) < w.h * 2;
      words.set(text, twin === undefined || same ? w : null);
    }
    return words;
  };
  const there = once(page);
  const pairs: Pair[] = [];
  for (const [text, w] of once(view)) {
    const twin = there.get(text);
    if (w && twin) pairs.push([w.x + w.w / 2, (w.y + w.h / 2) * viewShape, twin.x + twin.w / 2, (twin.y + twin.h / 2) * pageShape]);
  }
  return agree(pairs, within, 7);
}

const strict = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
const overlap = (a: Rect, b: Rect) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > Math.min(a.w, b.w) * 0.6 && Math.abs(a.y + a.h / 2 - b.y - b.h / 2) < Math.min(a.h, b.h) * 0.7;

/** Pieces of one code: capitals and digits with less than half a letter between them. Slanted print is often cut up like this. */
function isStuck(a: Word | undefined, b: Word | undefined): boolean {
  if (!a || !b || !/^[A-Z0-9/.-]{2,}$/.test(a.text) || !/^[A-Z0-9/.-]{2,}$/.test(b.text)) return false;
  return b.x - a.x - a.w < (0.5 * b.w) / b.text.length;
}

export interface Vote {
  /** The spelling most readings agree on, letters and digits only, and as it was printed. */
  best: string;
  raw: string;
  /** How many pictures show that spelling, and how many show the next most common one. */
  forIt: number;
  against: number;
}

/** Compares every reading of a code or number at one spot. OCR slips differ from picture to picture; the print doesn't. */
export function vote(value: string, spot: Rect, page: number, looks: Look[], longest = 4): Vote {
  const wanted = looseCode(value);
  const weights = new Map<string, number>();
  const times = new Map<string, Set<number>>();
  const printed = new Map<string, string>();
  for (const look of looks) {
    let best: { text: string; raw: string; like: number; sure: number } | null = null;
    for (const line of look.words) {
      for (let i = 0; i < line.length; i++) {
        for (let n = i; n < Math.min(line.length, i + longest); n++) {
          const run = line.slice(i, n + 1);
          if (isStuck(line[i - 1], line[i]) || isStuck(line[n], line[n + 1])) continue; // only a piece of it
          const text = strict(run.map((w) => w.text).join(""));
          if (text.length > wanted.length * 1.3) break;
          const like = likeness(looseCode(text), wanted);
          if (like < 0.7 || run[0]!.page !== page || !overlap(around(run), spot)) continue;
          if (!best || like > best.like) best = { text, raw: run.map((w) => w.text).join(longest > 4 ? " " : "").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""), like, sure: Math.min(...run.map((w) => w.confidence ?? 90)) };
        }
      }
    }
    // A row number or a stray mark stuck to the value doesn't make it another spelling.
    const own = strict(value);
    if (best && best.text.includes(own) && best.text.length <= own.length + 2) best = { ...best, text: own, raw: value };
    if (!best) continue;
    weights.set(best.text, (weights.get(best.text) ?? 0) + 0.2 + (best.sure / 100) ** 2);
    times.set(best.text, (times.get(best.text) ?? new Set()).add(look.shot));
    printed.set(best.text, best.raw);
  }
  const order = [...weights].sort((a, b) => b[1] - a[1] || Number(b[0] === strict(value)) - Number(a[0] === strict(value)));
  const best = order[0]?.[0] ?? strict(value);
  // Slips are all different, so what counts against a spelling is the next most common one, not all of them.
  const against = Math.max(0, ...[...times].filter(([text]) => text !== best).map(([, shots]) => shots.size));
  return { best, raw: printed.get(best) ?? value, forIt: times.get(best)?.size ?? 0, against };
}

/**
 * The text of one pass, with every word settled by all the readings of that spot: the spelling
 * read most often and most surely wins. A slip in one picture is outvoted by the others, and a
 * blurred picture can't undo what a clear one showed.
 */
export function settle(base: Look, looks: Look[]): string {
  // The codes pass knows only capitals and digits, so it has no say in ordinary words.
  const others = looks.filter((l) => l !== base && (l.pass === "codes") === (base.pass === "codes")).map((l) => l.words);
  return base.words
    .map((line, i) => {
      let text = base.lines[i]!;
      let from = 0;
      for (let k = 0; k < line.length; ) {
        // A code can be read as two or three words in one picture and as one in the others.
        let run = [line[k]!];
        for (let n = 3; n > 1; n--) {
          const longer = line.slice(k, k + n);
          if (longer.length === n && (longer.every((w, j) => j === 0 || isStuck(longer[j - 1], w)) || isOneWord(longer, others))) {
            run = longer;
            break;
          }
        }
        k += run.length;
        const start = text.indexOf(run[0]!.text, from);
        const last = run.at(-1)!.text;
        const end = run.length === 1 ? start + last.length : text.indexOf(last, start + run[0]!.text.length) + last.length;
        if (start < 0 || end < start + last.length) continue;
        const best = spelling(run, others);
        text = text.slice(0, start) + best + text.slice(end);
        from = start + best.length;
      }
      return text;
    })
    .join("");
}

/**
 * How much a reading counts. Tesseract trusts dictionary words and doubts codes it read perfectly
 * well, so even a doubted reading counts for something: slips are all different, and the right one repeats.
 */
const weigh = (words: Word[]) => 0.2 + (Math.min(...words.map((w) => w.confidence ?? 90)) / 100) ** 2;

/** What another reading has at the spot of these words: the words that fill it, or nothing when they don't line up. */
function twinOf(spot: Rect, look: Word[][]): Word[] | null {
  for (const line of look) {
    const there = line.filter((w) => {
      const shared = Math.min(spot.x + spot.w, w.x + w.w) - Math.max(spot.x, w.x);
      return shared > w.w * 0.6 && Math.abs(spot.y + spot.h / 2 - w.y - w.h / 2) < Math.min(spot.h, w.h) * 0.6;
    });
    if (there.length === 0 || there.length > 3) continue;
    const all = around(there);
    if (all.w > spot.w * 0.78 && all.w < spot.w * 1.28) return there;
  }
  return null;
}

/** Whether the other readings see a single word where this one has several. */
function isOneWord(run: Word[], others: Word[][][]): boolean {
  let [one, several] = [0, weigh(run)];
  for (const look of others) {
    const there = twinOf(around(run), look);
    if (there?.length === 1) one += weigh(there);
    else if (there) several += weigh(there);
  }
  return one > several;
}

function spelling(run: Word[], others: Word[][][]): string {
  const scores = new Map<string, number>();
  const add = (words: Word[]) => {
    const text = words.map((w) => w.text).join("");
    scores.set(text, (scores.get(text) ?? 0) + weigh(words));
  };
  add(run);
  for (const look of others) {
    const there = twinOf(around(run), look);
    if (there) add(there);
  }
  return [...scores].sort((a, b) => b[1] - a[1])[0]![0];
}

/** How much a reading holds: long, surely read words count most. */
const holds = (look: Look) => look.words.flat().reduce((t, w) => t + ((w.confidence ?? 0) / 100) ** 2 * Math.min(12, w.text.length), 0);

/** The fullest reading of a pass, or none yet. */
export function fullest(looks: Look[], pass: Pass): Look | undefined {
  return looks.filter((l) => l.pass === pass).sort((a, b) => holds(b) - holds(a))[0];
}

/** The server's answer with ids, so each value can be found on the paper. */
export const valuesOf = (found: Found) => ({ ...found, lines: found.lines.map((l, i) => ({ ...l, id: String(i) })) });

export interface Checked {
  findings: Finding[];
  /** "supplier", "number", "date" and "lines", when two readings agree on them. */
  sure: Set<string>;
  /** The same, when nothing was found for them. */
  missing: Set<string>;
  /** Where the values are that only one reading shows, or that readings disagree on. */
  doubts: { page: number; rect: Rect }[];
  /** Values to write differently: at least two readings agree on another spelling, and more than on this one. */
  fixes: { from: string; to: string }[];
}

const COLUMNS = ["DESCRIPTION", "PARTICULARS", "HSNSAC", "QUANTITY", "RATE", "AMOUNT", "QTY", "HSN"];
/** The tax summary under the order rows has a rate and an amount too, but none of these. */
const NEEDED = ["DESCRIPTION", "PARTICULARS", "HSNSAC", "QUANTITY", "QTY", "HSN"];
const ENDS = ["CHARGEABLE", "TAXABLE", "DECLARATION"];

/**
 * Where the order rows are, from the column headings, wherever the readings put them. Print is
 * matched loosely and word by word: across a fold, one heading row is often read as two lines.
 * Heights are in page widths, as `level` gives them.
 */
export function tableIn(looks: Look[], page: number, level: (w: Word) => number, print: Region): { top: number; bottom: number } | null {
  const like = (w: Word, names: string[]) => names.find((n) => likeness(strict(w.text), n) >= 0.74);
  const words = looks.filter((l) => l.pass !== "codes").flatMap((l) => l.words.flat()).filter((w) => w.page === page && w.text.length >= 3);
  const headings = words.flatMap((w) => ((name) => (name ? [{ name, y: level(w), h: w.h }] : []))(like(w, COLUMNS))).sort((a, b) => a.y - b.y);
  for (const first of headings) {
    const row = headings.filter((h) => h.y >= first.y - 0.001 && h.y < first.y + 0.022);
    if (new Set(row.map((h) => h.name)).size < 2 || !row.some((h) => NEEDED.includes(h.name))) continue;
    const top = Math.max(0, first.y - 0.022);
    const ends = words.filter((w) => level(w) > first.y + 0.08 && like(w, ENDS)).map(level);
    return { top, bottom: Math.max(top + 0.14, ends.length > 0 ? Math.min(...ends) - 0.005 : print.bottom) };
  }
  return null;
}

/** Long enough and with enough digits to be an invoice number, and not a stray piece of an address. */
const isNumber = (s: string) => strict(s).length >= 5 && s.replace(/\D/g, "").length >= 3;

/** A long number, or one with its separators ("PTPL-T1234/26-27"), is more likely the whole of it than a short run ("5QF17"). */
const numberWorth = (s: string) => (!isNumber(s) ? 0 : /[/-]/.test(s) || strict(s).length >= 8 ? 1 : 0.6);

/** A name that starts with a stray letter ("I Technologies Pvt. Ltd.") lost the word that says whose it is. */
const supplierWorth = (s: string) => (!s ? 0 : /^\W*[A-Z0-9&.]{2,}/i.test(s) ? 1 : 0.6);

/** How good an answer is, to tell when a new reading made it worse. A line without its code or quantity is likely not a line. */
export function worth(found: Found): number {
  return supplierWorth(found.supplier) + numberWorth(found.invoiceNumber) + (found.invoiceDate ? 1 : 0) + found.lines.reduce((t, l) => t + ((l.productCode || l.description) && l.orderedQty !== null ? 1 : -0.5), 0);
}

/** Where the invoice number is printed, from its label, for when the number itself can't be made out. */
function besideLabel(looks: Look[]): { page: number; rect: Rect } | null {
  for (const line of looks.flatMap((l) => l.words)) {
    const i = line.findIndex((w, k) => /^\W*invoice\W*$/i.test(w.text) && /^\W*(?:no|number|num)\b/i.test(line[k + 1]?.text ?? ""));
    const label = line[i];
    if (label) return { page: label.page, rect: { x: label.x, y: label.y + label.h * 0.4, w: Math.min(0.26, 1 - label.x), h: label.h * 2 } };
  }
  return null;
}

/** Holds the answer against every reading: where each value is, and whether more than one picture shows it. */
export function check(found: Found, looks: Look[]): Checked {
  const values = valuesOf(found);
  const findings = locate(looks.flatMap((l) => l.words), values);
  const each = looks.map((l) => ({ shot: l.shot, keys: new Set(locate(l.words, values).map((f) => f.key)) }));
  const times = (key: string) => new Set(each.filter((l) => l.keys.has(key)).map((l) => l.shot)).size;
  const doubts: Checked["doubts"] = [];
  const fixes: Checked["fixes"] = [];
  const settled = (key: string, value: string, longest?: number, least = 2) => {
    const spot = findings.find((f) => f.key === key);
    if (!spot) return false;
    const v = vote(value, around(spot.rects), spot.page, looks, longest);
    if (v.best !== strict(value) && v.forIt >= 2 && v.forIt > v.against && Math.abs(v.best.length - strict(value).length) <= 2) fixes.push({ from: value, to: v.raw });
    return v.best === strict(value) && v.forIt >= least && v.forIt > v.against * (least - 1);
  };
  const doubt = (...keys: string[]) => {
    for (const f of findings) if (keys.includes(f.key)) doubts.push({ page: f.page, rect: around(f.rects) });
  };
  const sure = new Set<string>();
  const missing = new Set<string>();
  if (!found.supplier) missing.add("supplier");
  else if (settled("supplier", found.supplier, 8)) sure.add("supplier");
  else doubt("supplier");
  if (!found.invoiceNumber) missing.add("number");
  // The number matters most, so three pictures have to agree on it, and one of them has to be a close-up.
  if (isNumber(found.invoiceNumber) && settled("number", found.invoiceNumber, 4, 3) && looks.some((l) => l.pass === "close" && l.words.some((line) => strict(line.map((w) => w.text).join("")).includes(strict(found.invoiceNumber))))) sure.add("number");
  else {
    // An address or an order number can be taken for it, so what is beside its label is read as well.
    if (isNumber(found.invoiceNumber)) doubt("number");
    const spot = besideLabel(looks);
    if (spot) doubts.push(spot);
  }
  if (!found.invoiceDate) missing.add("date");
  // Which of the printed dates it is depends on where the number is, so an unsure number leaves it unsure.
  else if (times("date") >= 2 && sure.has("number")) sure.add("date");
  else if (times("date") < 2) doubt("date");

  // The invoice's own total proves the quantities at once. One the rows don't add up to means a row is missing or misread.
  const added = values.lines.reduce((t, l) => t + (l.orderedQty ?? 0), 0);
  const proven = found.total !== null && values.lines.length > 0 && Math.abs(added - found.total) < 0.001;
  const lines = values.lines.map((l) => {
    const code = l.productCode ? settled(`code:${l.id}`, l.productCode) : times(`desc:${l.id}`) >= 2;
    const serials = l.serials.length === 0 || l.orderedQty === null || l.serials.length === l.orderedQty;
    const quantity = l.orderedQty !== null && (proven || times(`qty:${l.id}`) >= 2);
    if (!code) doubt(l.productCode ? `code:${l.id}` : `desc:${l.id}`);
    if (!quantity) doubt(`qty:${l.id}`);
    if (!serials) doubt(`serials:${l.id}`);
    return code && quantity && serials;
  });
  if (lines.length === 0) missing.add("lines");
  else if (lines.every(Boolean) && (proven || found.total === null)) sure.add("lines");
  return { findings, sure, missing, doubts, fixes };
}
