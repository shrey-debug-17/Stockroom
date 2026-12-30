import type { LabelRect } from "./labelFinder";

/** The square the model looks at, and how sure it has to be. Measured with training/crossval.py. */
export const SIDE = 640;
export const SURE = 0.5;
/** Two boxes that share this much of their area are one item, found twice. */
const SAME = 0.45;
/**
 * Labels on a pallet seen from afar are a few pixels wide in the model's square: smaller than this share
 * of the photo's longer side. It hardly sees them there (HINT), so they are counted from closer views,
 * this many times as large.
 */
const TINY = 0.05;
export const HINT = 0.1;
const CLOSER = 2.5;
/** A pallet has at least this many boxes. Fewer tiny ones are things behind the product. */
const PALLET = 8;

/** A part of the photo, in its pixels. */
export interface View {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** An item, as shares of the photo. */
export type Item = LabelRect & { sure: number };

/** How a view is fitted into the model's square: scaled, and centred with even bars. */
export function fitted(width: number, height: number): { scale: number; left: number; top: number } {
  const scale = SIDE / Math.max(width, height);
  return { scale, left: (SIDE - width * scale) / 2, top: (SIDE - height * scale) / 2 };
}

/** Overlapping parts of the photo that together show all of it, closer. */
export function closeViews(width: number, height: number): View[] {
  const side = Math.max(width, height) / CLOSER;
  const starts = (length: number) => {
    if (length <= side) return [0];
    const steps = Math.ceil((length - side) / (0.6 * side));
    return Array.from({ length: steps + 1 }, (_, i) => (i * (length - side)) / steps);
  };
  return starts(height).flatMap((y) => starts(width).map((x) => ({ x, y, w: Math.min(side, width), h: Math.min(side, height) })));
}

const area = (r: LabelRect) => r.w * r.h;
const shared = (a: LabelRect, b: LabelRect) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** Each item once, surest first. */
export function onceEach(items: Item[]): Item[] {
  const kept: Item[] = [];
  for (const item of [...items].sort((a, b) => b.sure - a.sure)) {
    const again = kept.some((k) => {
      const both = shared(item, k);
      return both > SAME * (area(item) + area(k) - both) || both > 0.7 * Math.min(area(item), area(k));
    });
    if (!again) kept.push(item);
  }
  return kept;
}

/**
 * The items in the model's answer for one view. The answer has a column for every place the model looks
 * at: centre x and y, width, height, and how sure it is. An item cut by a view's edge inside the photo is
 * left to the next view, which shows all of it.
 */
export function itemsIn(answer: Float32Array, view: View, width: number, height: number, least = SURE): Item[] {
  const places = answer.length / 5;
  const { scale, left, top } = fitted(view.w, view.h);
  const found: Item[] = [];
  for (let i = 0; i < places; i++) {
    const sure = answer[4 * places + i]!;
    if (sure < least) continue;
    const [cx, cy, w, h] = [answer[i]! - left, answer[places + i]! - top, answer[2 * places + i]!, answer[3 * places + i]!];
    const [right, bottom] = [view.w * scale, view.h * scale];
    const [x1, y1, x2, y2] = [Math.max(0, cx - w / 2), Math.max(0, cy - h / 2), Math.min(right, cx + w / 2), Math.min(bottom, cy + h / 2)];
    if (x2 <= x1 || y2 <= y1) continue;
    const edge = 4;
    const inside = { left: view.x > 0, top: view.y > 0, right: view.x + view.w < width - 1, bottom: view.y + view.h < height - 1 };
    if ((inside.left && x1 < edge) || (inside.top && y1 < edge) || (inside.right && x2 > right - edge) || (inside.bottom && y2 > bottom - edge)) continue;
    found.push({ x: (view.x + x1 / scale) / width, y: (view.y + y1 / scale) / height, w: (x2 - x1) / scale / width, h: (y2 - y1) / scale / height, sure });
  }
  return onceEach(found);
}

const isTiny = (r: LabelRect, width: number, height: number) => Math.sqrt(area(r) * width * height) < TINY * Math.max(width, height);

/** Without the labels of other stock behind the goods: those are less than half as large as the usual one. */
export function upFront(items: Item[], width: number, height: number): Item[] {
  const size = (r: Item) => Math.sqrt(area(r) * width * height);
  const usual = items.map(size).sort((a, b) => a - b)[items.length >> 1] ?? 0;
  return items.filter((r) => size(r) >= 0.45 * usual);
}

/** In reading order, row by row, so the numbers on the photo can be followed with a finger. */
export function inRows(items: Item[]): Item[] {
  const rows: Item[][] = [];
  for (const item of [...items].sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2))) {
    const row = rows.at(-1);
    if (row && item.y + item.h / 2 < row[0]!.y + row[0]!.h) row.push(item);
    else rows.push([item]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.x - b.x));
}

/** Whether the photo may show a pallet from afar. `hints` are all items, also the ones it isn't sure of. */
export function maybePallet(hints: Item[], width: number, height: number): boolean {
  return !hints.some((r) => r.sure >= SURE) || hints.filter((r) => isTiny(r, width, height)).length > 2;
}

/** The count from the closer views, if it is a pallet and they show clearly more than the whole photo did. */
export function closer(whole: Item[], close: Item[], width: number, height: number): Item[] {
  const small = close.filter((r) => isTiny(r, width, height));
  return small.length >= PALLET && small.length > 0.7 * close.length && small.length > 1.2 * whole.length ? small : whole;
}
