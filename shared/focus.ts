/**
 * Finds the part of a photo that is in focus. A phone focuses on the product being photographed,
 * so cartons, shelves and the floor behind it come out blurred. Labels and text there are not
 * what was photographed and are left out.
 *
 * Takes RGBA pixels of a photo already scaled down to about 900 pixels on its long side.
 */

export interface Area {
  /** Fractions of the photo's width and height, 0 to 1. */
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface FocusMap {
  cols: number;
  rows: number;
  /** Cell size in pixels. */
  cell: number;
  width: number;
  height: number;
  /** How sharp each cell is, as a share of the sharpest part of the photo (0 to 1+). */
  sharpness: Float32Array;
}

const CELL = 30;
/** A cell at least this sharp, compared with the sharpest part of the photo, is in focus. */
const IN_FOCUS = 0.45;
/** A label whose sharpest part is below this is in the blurred background. */
const LABEL_IN_FOCUS = 0.35;

export function focusMap(rgba: Uint8ClampedArray, width: number, height: number): FocusMap {
  const grey = new Float32Array(width * height);
  for (let i = 0; i < grey.length; i++) grey[i] = 0.299 * rgba[i * 4]! + 0.587 * rgba[i * 4 + 1]! + 0.114 * rgba[i * 4 + 2]!;
  const cols = Math.ceil(width / CELL);
  const rows = Math.ceil(height / CELL);
  const energy = new Float32Array(cols * rows);
  // Sharp edges (print, the edge of a label) change brightness from one pixel to the next;
  // blurred ones change slowly. Each cell is scored by its strongest edges, not its average,
  // so a label with a lot of white space still counts as sharp.
  const histograms = new Uint32Array(cols * rows * 256);
  const counts = new Uint32Array(cols * rows);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const edge = Math.abs(grey[i - 1]! + grey[i + 1]! + grey[i - width]! + grey[i + width]! - 4 * grey[i]!);
      const c = Math.floor(y / CELL) * cols + Math.floor(x / CELL);
      histograms[c * 256 + Math.min(255, Math.round(edge))]!++;
      counts[c]!++;
    }
  }
  for (let c = 0; c < energy.length; c++) {
    let seen = 0;
    const want = counts[c]! * 0.9;
    for (let b = 0; b < 256; b++) {
      seen += histograms[c * 256 + b]!;
      if (seen >= want) {
        energy[c] = b;
        break;
      }
    }
  }
  const sorted = Float32Array.from(energy).sort();
  const sharpest = Math.max(1, sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.97))]!);
  const sharpness = energy.map((e) => e / sharpest);
  return { cols, rows, cell: CELL, width, height, sharpness };
}

/** How sharp the sharpest part of an area is, as a share of the sharpest part of the photo. */
export function sharpnessOf(map: FocusMap, area: { x: number; y: number; w: number; h: number }): number {
  const c0 = Math.max(0, Math.floor((area.x * map.width) / map.cell));
  const c1 = Math.min(map.cols - 1, Math.floor(((area.x + area.w) * map.width) / map.cell));
  const r0 = Math.max(0, Math.floor((area.y * map.height) / map.cell));
  const r1 = Math.min(map.rows - 1, Math.floor(((area.y + area.h) * map.height) / map.cell));
  let best = 0;
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) best = Math.max(best, map.sharpness[r * map.cols + c]!);
  return best;
}

/** Keeps the labels that are in focus. */
export function inFocus<T extends { x: number; y: number; w: number; h: number }>(labels: T[], map: FocusMap): T[] {
  return labels.filter((l) => sharpnessOf(map, l) >= LABEL_IN_FOCUS);
}

/**
 * The part of the photo holding the product in focus, or null when most of the photo is in focus
 * (a stack of boxes shot straight on), where there is no background to leave out. Single sharp
 * specks (a shoe, a corner of the floor) don't count; groups of sharp cells do.
 */
export function subjectArea(map: FocusMap): Area | null {
  const { cols, rows } = map;
  const sharp = new Uint8Array(cols * rows);
  for (let i = 0; i < sharp.length; i++) sharp[i] = map.sharpness[i]! >= IN_FOCUS ? 1 : 0;
  // Sharp cells one cell apart belong together: print on a label has white space between lines.
  const seen = new Uint8Array(cols * rows);
  let left = cols, top = rows, right = -1, bottom = -1;
  for (let start = 0; start < sharp.length; start++) {
    if (!sharp[start] || seen[start]) continue;
    const group: number[] = [];
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop()!;
      group.push(i);
      const x = i % cols, y = Math.floor(i / cols);
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          const j = ny * cols + nx;
          if (sharp[j] && !seen[j]) {
            seen[j] = 1;
            stack.push(j);
          }
        }
      }
    }
    if (group.length < 3) continue;
    for (const i of group) {
      const x = i % cols, y = Math.floor(i / cols);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (right < 0) return null;
  // One cell of margin, so print at the edge of the product isn't cut.
  const area = {
    left: Math.max(0, ((left - 1) * map.cell) / map.width),
    top: Math.max(0, ((top - 1) * map.cell) / map.height),
    right: Math.min(1, ((right + 2) * map.cell) / map.width),
    bottom: Math.min(1, ((bottom + 2) * map.cell) / map.height),
  };
  return (area.right - area.left) * (area.bottom - area.top) >= 0.7 ? null : area;
}
