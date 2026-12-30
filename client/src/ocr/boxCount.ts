import type { LabelRect } from "./labelFinder";
import { looseCode } from "../rules/lines";

/**
 * Suggests how many boxes a photo shows by counting their labels. Only labels that are
 * visible are counted: boxes hidden behind others, or cut off at the edge of the photo, are not.
 */

export interface Spot {
  format: string;
  x: number;
  y: number;
  size: number;
}

export interface BoxesSeen {
  count: number;
  /**
   * How they were found. "model": by the model trained on the team's own photos. "labels": by the labels' shape. "qr": by their QR codes or barcodes.
   * "text": by the product code being read once per label. "marked": a person marked them.
   */
  by: "model" | "labels" | "qr" | "text" | "marked";
  /** Where the labels are, to outline them on the photo. Only when found by the model or by shape. */
  spots: LabelRect[];
  /** Quarter turns the photo was read at, so outlines are only drawn on the same view. */
  turns: number;
}

/** What reading a photo can find on its own, before anyone corrects it. */
export type Found = BoxesSeen & { by: "model" | "labels" | "qr" | "text" };

/**
 * Label outlines found on a turned copy of the photo, moved back onto the photo as it was taken,
 * so they can be drawn on it. Reading turns the photo clockwise.
 */
export function onPhoto(spots: LabelRect[], turns: number): LabelRect[] {
  const k = ((turns % 4) + 4) % 4;
  if (k === 0) return spots.map(({ x, y, w, h }) => ({ x, y, w, h }));
  return spots.map((r) => {
    let corners: [number, number][] = [[r.x, r.y], [r.x + r.w, r.y + r.h]];
    // One clockwise turn takes (x, y) to (1 - y, x); undo it k times.
    for (let i = 0; i < k; i++) corners = corners.map(([u, v]) => [v, 1 - u]);
    const [[x1, y1], [x2, y2]] = corners as [[number, number], [number, number]];
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
  });
}

/**
 * Codes found in overlapping views of the photo are merged when they sit in the same place.
 * If a label carries two kinds of code, only the most common kind is counted, so one box is
 * never counted twice.
 */
export function countLabels(spots: Spot[]): number {
  const byFormat = new Map<string, Spot[]>();
  for (const spot of spots) {
    const kept = byFormat.get(spot.format) ?? [];
    const seen = kept.some((k) => Math.hypot(k.x - spot.x, k.y - spot.y) < Math.max(k.size, spot.size) * 0.6);
    if (!seen) kept.push(spot);
    byFormat.set(spot.format, kept);
  }
  return Math.max(0, ...[...byFormat.values()].map((s) => s.length));
}

/**
 * Whether the labels found by shape belong to the item whose codes were read. A label holds its
 * QR code or barcode. When codes were read and none sits inside a found patch, the patches are
 * something else: cartons in the background of a close-up, or stickers and shine on a bag. Then
 * only the codes are trusted. Spots are in pixels of a photo `width` by `height`.
 */
export function shapesHoldCodes(shapes: LabelRect[], spots: Spot[], width: number, height: number): boolean {
  if (spots.length === 0 || shapes.length === 0) return true;
  return spots.some((spot) => {
    const [x, y] = [spot.x / width, spot.y / height];
    return shapes.some((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
  });
}

/**
 * Lines of OCR text that contain the product code. A label printing it once counts once. One
 * character added, dropped or misread is allowed for longer codes, the commonest OCR slip.
 */
export function countCodeMentions(text: string, productCode: string): number {
  const wanted = looseCode(productCode);
  if (wanted.length < 4) return 0;
  const slack = wanted.length >= 6 ? 1 : 0;
  return text
    .split("\n")
    .filter((line) => (line.match(/[A-Z0-9][A-Z0-9\-/.+]*[A-Z0-9]/gi) ?? []).some((token) => editDistance(looseCode(token), wanted) <= slack)).length;
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 1) return 2;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/**
 * One label is one box. Labels are found three ways: by their shape, by their codes and by their
 * text. Each can miss a label, and none should find one that isn't there, so the highest count is
 * the best guess, with shape winning a tie. One label says nothing beyond the default of one box,
 * so only two or more is suggested.
 */
export function boxesSeen(shapes: LabelRect[], codes: number, mentions: number, turns = 0): Found | null {
  const count = Math.max(shapes.length, codes, mentions);
  if (count < 2) return null;
  const by = shapes.length === count ? "labels" : codes === count ? "qr" : "text";
  return { count: Math.min(count, 500), by, spots: by === "labels" ? shapes.slice(0, 500) : [], turns };
}

/**
 * The model's count goes before the fixed rules', which count a second sticker as a second box and miss
 * white labels on white boxes. Only the codes may raise it: on 36 photos that people corrected they never
 * counted too many, and they are there on goods the model has not learned. Where the model sees nothing,
 * or couldn't look, the rules count. With one product in focus, two or three "items" that share one code
 * are the maker's label and the importer's on one box.
 */
export function best(items: LabelRect[] | null, codes: number, rules: Found | null, closeUpOfOne = false, turns = 0): Found | null {
  if (!items || items.length === 0) return rules;
  if (closeUpOfOne && codes < 2 && items.length < 4) return null;
  if (codes > items.length) return codes < 2 ? null : { count: Math.min(codes, 500), by: "qr", spots: [], turns };
  return items.length < 2 ? null : { count: Math.min(items.length, 500), by: "model", spots: items.slice(0, 500), turns };
}
