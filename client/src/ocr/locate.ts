import { findDates } from "../rules/dates";
import { looseCode } from "../rules/lines";

/** Places on a page are fractions of its width and height, from the top left. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Word extends Rect {
  text: string;
  page: number;
  /** How sure the reader was, 0 to 100. A digital PDF's words have none. */
  confidence?: number;
}

/** A value from the invoice and where it is printed. */
export interface Finding {
  /** "supplier", "number", "date", or "code:", "qty:", "desc:" or "serials:" with the line's id. */
  key: string;
  page: number;
  rects: Rect[];
}

export interface Values {
  supplier: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  lines: { id: string; productCode: string; description: string; orderedQty: number | null; serials: string[] }[];
}

export function linesOf(words: Word[]): Word[][] {
  const lines: Word[][] = [];
  for (const w of [...words].sort((a, b) => a.y - b.y)) {
    const line = lines.find((l) => Math.abs(l[0]!.y + l[0]!.h / 2 - w.y - w.h / 2) < Math.min(l[0]!.h, w.h) * 0.5);
    if (line) line.push(w);
    else lines.push([w]);
  }
  return lines.map((l) => l.sort((a, b) => a.x - b.x));
}

export function around(rects: Rect[]): Rect {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y };
}

/** The part of the page that has print on it, with a margin: a photo often has a table and a hand around the paper. */
export function printedArea(lines: Word[][], page = 1): Rect | null {
  const words = lines.flat().filter((w) => w.page === page && /[A-Za-z0-9]{3}/.test(w.text));
  if (words.length < 12) return null;
  // The outer 1% on each side is ignored, so one speck read as a word doesn't widen the frame.
  const at = (values: number[], share: number) => values.sort((a, b) => a - b)[Math.round((values.length - 1) * share)]!;
  const left = Math.max(0, at(words.map((w) => w.x), 0.01) - 0.03);
  const top = Math.max(0, at(words.map((w) => w.y), 0.01) - 0.03);
  const right = Math.min(1, at(words.map((w) => w.x + w.w), 0.99) + 0.03);
  const bottom = Math.min(1, at(words.map((w) => w.y + w.h), 0.99) + 0.03);
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/** 1 for the same text, 0 for nothing in common, counting letters that differ. */
export function likeness(a: string, b: string): number {
  if (a === b) return 1;
  const size = Math.max(a.length, b.length);
  if (size === 0 || Math.abs(a.length - b.length) > size * 0.3) return 0;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return 1 - row[b.length]! / size;
}

interface Run {
  text: string;
  rect: Rect;
  page: number;
}
interface Match extends Run {
  like: number;
}

const middleY = (r: Rect) => r.y + r.h / 2;
const middleX = (r: Rect) => r.x + r.w / 2;

/** Some invoices print the code and its description as one word, with "^" between them. */
function parted(word: Word): Word[] {
  if (!word.text.includes("^")) return [word];
  const letter = word.w / word.text.length;
  return [...word.text.matchAll(/[^^]+/g)].map((m) => ({ ...word, text: m[0], x: word.x + m.index * letter, w: m[0].length * letter }));
}

/**
 * Where each value of a read invoice is printed. The values were already corrected (a misread
 * letter, a date rewritten), so the nearest matching print is looked for. A value that can't be
 * placed is left out: a box in the wrong spot is worse than none.
 */
export function locate(printed: Word[][], values: Values): Finding[] {
  const lines = printed.map((line) => line.flatMap(parted));
  // Every run of neighbouring words on a line, since a name or a code can be read as several.
  const runs: Run[] = [];
  for (const line of lines) {
    for (let i = 0; i < line.length; i++) {
      let text = "";
      for (let n = i; n < Math.min(line.length, i + 8); n++) {
        text += looseCode(line[n]!.text);
        if (text.length > 60) break;
        if (looseCode(line[n]!.text)) runs.push({ text, rect: around(line.slice(i, n + 1)), page: line[i]!.page });
      }
    }
  }
  const matches = (value: string, least: number, within: (r: Run) => boolean = () => true): Match[] => {
    const wanted = looseCode(value);
    if (wanted.length < 2) return [];
    const found = runs.filter((r) => within(r)).map((r) => ({ ...r, like: likeness(r.text, wanted) })).filter((r) => r.like >= least);
    const best = Math.max(0, ...found.map((r) => r.like));
    const near = found.filter((r) => r.like >= best - 0.03);
    // On creased paper one pass can stretch a word's box across the page; another pass has it right.
    const shape = (r: Run) => r.rect.w / r.rect.h;
    const narrowest = Math.min(...near.map(shape));
    return near
      .filter((r) => shape(r) <= narrowest * 1.8).sort((a, b) => a.page - b.page || a.rect.y - b.rect.y);
  };

  const out: Finding[] = [];
  const add = (key: string, page: number, ...rects: Rect[]) => out.push({ key, page, rects });

  const supplier = matches(values.supplier, 0.72)[0];
  if (supplier) add("supplier", supplier.page, supplier.rect);
  const number = matches(values.invoiceNumber, 0.75)[0];
  if (number) add("number", number.page, number.rect);

  if (values.invoiceDate) {
    const dates = lines.flatMap((line) => {
      const starts: number[] = [];
      let text = "";
      for (const w of line) {
        starts.push(text.length);
        text += `${w.text} `;
      }
      return findDates(text)
        .filter((d) => d.iso === values.invoiceDate)
        .map((d) => {
          const words = line.filter((w, i) => starts[i]! < d.index + d.length && starts[i]! + w.text.length > d.index);
          return { page: line[0]!.page, rect: around(words) };
        });
    });
    // The same day can be printed as an order or e-way bill date; the invoice's is beside its number.
    const far = (d: { page: number; rect: Rect }) => (number ? Math.abs(middleY(d.rect) - middleY(number.rect)) + Math.abs(middleX(d.rect) - middleX(number.rect)) * 0.3 + (d.page === number.page ? 0 : 9) : d.page + d.rect.y);
    const date = dates.sort((a, b) => far(a) - far(b))[0];
    if (date) add("date", date.page, date.rect);
  }

  const headings = lines.flat().filter((w) => /^\W*(?:qty|quantity|qnty)\W*$/i.test(w.text));
  // Rows are printed in order, so a code listed twice is taken from the next row down.
  let after = { page: 0, y: -1 };
  for (const line of values.lines) {
    const later = (m: Run) => m.page > after.page || (m.page === after.page && middleY(m.rect) > after.y);
    const pick = (all: Match[]) => all.find(later) ?? all[0];
    const code = pick(matches(line.productCode, 0.8));
    const near = (r: Run) => !code || (r.page === code.page && Math.abs(middleY(r.rect) - middleY(code.rect)) < code.rect.h * 3.2);
    const description = pick(matches(line.description, 0.7, near));
    const row = code ?? description;
    if (code) add(`code:${line.id}`, code.page, code.rect);

    if (row && line.orderedQty !== null) {
      const heading = headings.filter((h) => h.page === row.page && h.y < row.rect.y + row.rect.h).sort((a, b) => b.y - a.y)[0];
      const quantity = lines
        .flat()
        .filter((w) => w.page === row.page && /^\W*\d[\d,]*(?:\.\d+)?\W*(?:nos?|pcs?|units?|ea|sets?)?\W*$/i.test(w.text) && Number(w.text.replace(/[^\d.]/g, "").replace(/\.$/, "")) === line.orderedQty)
        .map((w) => ({ w, down: Math.abs(middleY(w) - middleY(row.rect)) / row.rect.h, across: heading ? Math.abs(middleX(w) - middleX(heading)) : middleX(w) > row.rect.x + row.rect.w ? 0.05 : 1 }))
        .filter((q) => q.down < 3.2 && q.across < 0.1)
        .sort((a, b) => a.across * 20 + a.down - b.across * 20 - b.down)[0];
      if (quantity) add(`qty:${line.id}`, row.page, quantity.w);
    }
    if (description) add(`desc:${line.id}`, description.page, description.rect);

    const serials = line.serials.flatMap((s) => matches(s, 0.9)[0] ?? []);
    if (serials.length > 0) add(`serials:${line.id}`, serials[0]!.page, ...serials.filter((s) => s.page === serials[0]!.page).map((s) => s.rect));
    if (row) after = { page: row.page, y: row.rect.y + row.rect.h };
  }
  return out;
}
