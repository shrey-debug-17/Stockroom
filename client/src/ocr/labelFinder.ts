/**
 * Finds the product labels on a stack of boxes by their shape: white, low-colour rectangles of
 * about the same size, standing out from cardboard. It reads nothing, so it still works when
 * a label is blurred, small or washed out by glare. One label is taken to mean one box.
 *
 * Takes RGBA pixels of a photo already scaled down to about 900 pixels on its long side. A label
 * on a tall stack can be as small as 1/2000 of the photo. Labels out of focus are left out.
 */

import { focusMap, inFocus } from "./focus";

export interface LabelRect {
  /** Fractions of the photo's width and height, 0 to 1. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** How far the label is turned from square, in degrees, -45 to 45. */
  angle?: number;
}

const CLOSE = 7; // fills the text, QR code and logo holes inside a label

export function findLabels(rgba: Uint8ClampedArray, width: number, height: number): LabelRect[] {
  const n = width * height;
  const v = new Float32Array(n);
  const s = new Float32Array(n);
  const [gr, gg, gb] = whiteBalance(rgba, n);
  for (let i = 0; i < n; i++) {
    const r = Math.min(255, rgba[i * 4]! * gr);
    const g = Math.min(255, rgba[i * 4 + 1]! * gg);
    const b = Math.min(255, rgba[i * 4 + 2]! * gb);
    const max = Math.max(r, g, b);
    v[i] = max;
    s[i] = max === 0 ? 0 : ((max - Math.min(r, g, b)) / max) * 255;
  }
  // "White" means less coloured than most of the photo, which is mostly cardboard, so a warm
  // or cool light doesn't change the answer.
  const maxColour = Math.max(50, percentile(s, 0.5) * 0.75);
  // Whiteness: bright and colourless together. In shade a label is barely brighter than the
  // cardboard around it, but it is always far less coloured.
  const white = new Float32Array(n);
  for (let i = 0; i < n; i++) white[i] = v[i]! - 1.2 * s[i]!;

  // Labels are separated from the cardboard several ways. Each one misses labels in some light
  // (a deep shadow, a tinted lamp, glare from a flash, grey cardboard), and the size, shape and
  // print checks stop any of them finding a label that isn't there.
  const whole = percentile(v, 0.98);
  const nearby = localWhite(v, width, height);
  const whiteNearby = localWhite(white, width, height);
  const whitest = percentile(white, 0.99);
  const cut = otsu(white);
  const tries: ((i: number) => boolean)[] = [
    (i) => v[i]! >= whole * 0.82 && s[i]! <= maxColour,
    (i) => v[i]! >= nearby[i]! * 0.82 && s[i]! <= maxColour,
    (i) => white[i]! >= whiteNearby[i]! * 0.72,
    // Stricter, for glare: where a flash washes the cardboard pale, only the label stays pure white.
    (i) => white[i]! >= whiteNearby[i]! * 0.88,
    (i) => white[i]! >= whitest * 0.55,
    (i) => white[i]! > cut,
  ];
  // Labels on cartons blurred in the background are not what was photographed.
  const focus = focusMap(rgba, width, height);
  const results = tries.map((isWhite) => inFocus(shapes(width, height, isWhite, v), focus));
  // The way that finds the most labels is trusted for their size. Labels the others find in
  // places it missed (a patch of glare, a deeper shadow) are added when they are the same size.
  const best = results.reduce((a, b) => (b.length > a.length ? b : a));
  if (best.length === 0) return [];
  const typical = median(best.map((r) => r.w * r.h));
  const labels = [...best];
  for (const found of results) {
    for (const r of found) {
      const size = r.w * r.h;
      if (size < 0.6 * typical || size > 1.7 * typical) continue;
      if (labels.some((l) => overlaps(l, r))) continue;
      labels.push(r);
    }
  }
  return inRows(withoutSecondStickers(labels));
}

/**
 * Some boxes carry a second, smaller sticker ("not for retail sale", a warning) right against
 * the label. One box is one label, so a patch much smaller than one it touches end to end is
 * left out. Labels on neighbouring boxes are about the same size and a box apart.
 */
function withoutSecondStickers(labels: LabelRect[]): LabelRect[] {
  const touching = (small: LabelRect, big: LabelRect) => {
    const across = (a0: number, a1: number, b0: number, b1: number) => Math.min(a1, b1) - Math.max(a0, b0);
    const overlapX = across(small.x, small.x + small.w, big.x, big.x + big.w);
    const overlapY = across(small.y, small.y + small.h, big.y, big.y + big.h);
    // A thin strip right against the label, above or below it (or beside it, on a photo taken
    // sideways). The label of the next box is about as thick, and further away.
    const stacked = overlapX >= 0.5 * small.w && small.h <= 0.5 * big.h && -overlapY < 0.35 * big.h;
    const sideBySide = overlapY >= 0.5 * small.h && small.w <= 0.5 * big.w && -overlapX < 0.35 * big.w;
    return stacked || sideBySide;
  };
  return labels.filter((small) => !labels.some((big) => big.w * big.h >= 1.6 * small.w * small.h && touching(small, big)));
}

function overlaps(a: LabelRect, b: LabelRect): boolean {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 && w * h > 0.15 * Math.min(a.w * a.h, b.w * b.h);
}

/** Numbered row by row, left to right, the way a person counts a stack. */
function inRows(labels: LabelRect[]): LabelRect[] {
  // A new row starts where the next label sits more than half a label lower, so a tilted photo
  // still reads as rows.
  const rowHeight = median(labels.map((r) => r.h));
  const middle = (r: LabelRect) => r.y + r.h / 2;
  const rows: LabelRect[][] = [];
  for (const label of [...labels].sort((a, b) => middle(a) - middle(b))) {
    const last = rows.at(-1);
    if (last && middle(label) - middle(last[0]!) < rowHeight / 2) last.push(label);
    else rows.push([label]);
  }
  return rows.flatMap((r) => r.sort((a, b) => a.x - b.x));
}

/**
 * Gains that make the brightest parts of the photo grey. Under a warm lamp a white label looks
 * cream, and would look as coloured as the cardboard without this.
 */
function whiteBalance(rgba: Uint8ClampedArray, n: number): [number, number, number] {
  const high = [0, 1, 2].map((c) => {
    const counts = new Uint32Array(256);
    for (let i = 0; i < n; i++) counts[rgba[i * 4 + c]!]!++;
    let seen = 0;
    for (let level = 255; level >= 0; level--) if ((seen += counts[level]!) >= n * 0.03) return Math.max(level, 1);
    return 1;
  });
  const top = Math.max(...high);
  return high.map((h) => Math.min(1.5, top / h)) as [number, number, number];
}

/** The threshold that best splits values into two groups (Otsu's method), on a 0 to 255 scale. */
function otsu(values: Float32Array): number {
  const counts = new Float64Array(256);
  for (const value of values) counts[Math.min(255, Math.max(0, Math.round(value)))]!++;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * counts[i]!;
  let [below, belowSum, best, threshold] = [0, 0, -1, 128];
  for (let t = 0; t < 256; t++) {
    below += counts[t]!;
    if (below === 0) continue;
    const above = values.length - below;
    if (above === 0) break;
    belowSum += t * counts[t]!;
    const between = below * above * (belowSum / below - (sum - belowSum) / above) ** 2;
    if (between > best) [best, threshold] = [between, t];
  }
  return threshold;
}

function shapes(width: number, height: number, isWhite: (i: number) => boolean, v: Float32Array): LabelRect[] {
  let mask: Uint8Array = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i++) mask[i] = isWhite(i) ? 1 : 0;
  mask = morph(morph(mask, width, height, CLOSE, 1), width, height, CLOSE, 0);

  const area = width * height;
  const found: { rect: LabelRect; size: number }[] = [];
  for (const c of components(mask, width, height)) {
    const boxW = c.right - c.left + 1;
    const boxH = c.bottom - c.top + 1;
    // Big enough to be a label, small enough not to be a sheet of paper or the floor, filled
    // like a rectangle and not too long and thin. The rectangle is measured at the label's own
    // angle, because labels on a stack are rarely square to the camera.
    if (c.size < 0.0005 * area || c.size > 0.12 * area) continue;
    const fit = tightestRectangle(c.pixels, mask, width);
    if (c.size / fit.area < 0.7) continue;
    if (fit.long / fit.short > 4) continue;
    // A label carries print: a code, a QR code, a logo. A plain pale patch (a wall, a sheet,
    // the floor) has almost none.
    if (inkShare(c, v, width) < 0.01) continue;
    found.push({ rect: { x: c.left / width, y: c.top / height, w: boxW / width, h: boxH / height, angle: fit.angle }, size: c.size });
  }
  if (found.length === 0) return [];
  // The labels on one stack are about the same size; something much bigger or smaller is not one.
  const typical = median(found.map((f) => f.size));
  return found.filter((f) => f.size >= 0.4 * typical && f.size <= 2.5 * typical).map((f) => f.rect);
}

/** The brightest value within about a quarter of the photo, smoothed. */
function localWhite(v: Float32Array, width: number, height: number): Float32Array {
  const cell = 8;
  const gw = Math.ceil(width / cell);
  const gh = Math.ceil(height / cell);
  let grid: Float32Array = new Float32Array(gw * gh);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const g = Math.floor(y / cell) * gw + Math.floor(x / cell);
      grid[g] = Math.max(grid[g]!, v[y * width + x]!);
    }
  }
  const reach = Math.max(1, Math.round(Math.max(width, height) / 8 / cell));
  grid = slide(grid, gw, gh, reach, Math.max);
  for (let pass = 0; pass < 3; pass++) grid = slide(grid, gw, gh, Math.max(1, Math.round(reach / 2)), null);

  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const gy = Math.min(Math.max((y + 0.5) / cell - 0.5, 0), gh - 1);
    const y0 = Math.floor(gy);
    const y1 = Math.min(y0 + 1, gh - 1);
    for (let x = 0; x < width; x++) {
      const gx = Math.min(Math.max((x + 0.5) / cell - 0.5, 0), gw - 1);
      const x0 = Math.floor(gx);
      const x1 = Math.min(x0 + 1, gw - 1);
      const top = grid[y0 * gw + x0]! * (1 - (gx - x0)) + grid[y0 * gw + x1]! * (gx - x0);
      const bottom = grid[y1 * gw + x0]! * (1 - (gx - x0)) + grid[y1 * gw + x1]! * (gx - x0);
      out[y * width + x] = top * (1 - (gy - y0)) + bottom * (gy - y0);
    }
  }
  return out;
}

/** A square window over the grid, rows then columns: the maximum, or the mean when `pick` is null. */
function slide(grid: Float32Array, w: number, h: number, r: number, pick: ((...n: number[]) => number) | null): Float32Array {
  const pass = (src: Float32Array, horizontal: boolean) => {
    const dst = new Float32Array(src.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let best = pick ? -Infinity : 0;
        let count = 0;
        for (let d = -r; d <= r; d++) {
          const xx = horizontal ? x + d : x;
          const yy = horizontal ? y : y + d;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const value = src[yy * w + xx]!;
          if (pick) best = value > best ? value : best;
          else best += value;
          count++;
        }
        dst[y * w + x] = pick ? best : best / count;
      }
    }
    return dst;
  };
  return pass(pass(grid, true), false);
}

/** Dilation (keep = 1) or erosion (keep = 0) of a 0/1 mask with a square window. The photo's edge eats nothing away. */
function morph(mask: Uint8Array, width: number, height: number, size: number, keep: 0 | 1): Uint8Array {
  const r = Math.floor(size / 2);
  /** Along each line of pixels, how many in the window have the value is kept up to date. */
  const run = (src: Uint8Array, lines: number, length: number, nextLine: number, next: number) => {
    const dst = new Uint8Array(src.length);
    for (let line = 0; line < lines; line++) {
      const start = line * nextLine;
      let hits = 0;
      for (let k = 0; k < Math.min(r, length); k++) if (src[start + k * next] === keep) hits++;
      for (let k = 0; k < length; k++) {
        if (k + r < length && src[start + (k + r) * next] === keep) hits++;
        if (k - r - 1 >= 0 && src[start + (k - r - 1) * next] === keep) hits--;
        dst[start + k * next] = hits > 0 ? keep : 1 - keep;
      }
    }
    return dst;
  };
  return run(run(mask, height, width, width, 1), width, height, 1, width);
}

/** The smallest rectangle around a patch at any angle, tried every 2 degrees. Its outermost pixels are on its edge. */
function tightestRectangle(patch: number[], mask: Uint8Array, width: number): { area: number; long: number; short: number; angle: number } {
  const pixels = patch.filter((i) => {
    const x = i % width;
    return x === 0 || x === width - 1 || !mask[i - 1] || !mask[i + 1] || !mask[i - width] || !mask[i + width];
  });
  let best = { area: Infinity, long: 0, short: 0, angle: 0 };
  for (let degrees = 0; degrees < 90; degrees += 2) {
    const cos = Math.cos((degrees * Math.PI) / 180);
    const sin = Math.sin((degrees * Math.PI) / 180);
    let [minU, maxU, minV, maxV] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const i of pixels) {
      const x = i % width;
      const y = (i - x) / width;
      const u = x * cos + y * sin;
      const v = y * cos - x * sin;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const [a, b] = [maxU - minU + 1, maxV - minV + 1];
    if (a * b < best.area) best = { area: a * b, long: Math.max(a, b), short: Math.min(a, b), angle: degrees > 45 ? degrees - 90 : degrees };
  }
  return best;
}

interface Component {
  pixels: number[];
  size: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function components(mask: Uint8Array, width: number, height: number): Component[] {
  const seen = new Uint8Array(mask.length);
  const stack = new Int32Array(mask.length);
  const out: Component[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    const c: Component = { pixels: [], size: 0, left: width, top: height, right: 0, bottom: 0 };
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    while (top > 0) {
      const i = stack[--top]!;
      const x = i % width;
      const y = (i - x) / width;
      c.size++;
      c.pixels.push(i);
      if (x < c.left) c.left = x;
      if (x > c.right) c.right = x;
      if (y < c.top) c.top = y;
      if (y > c.bottom) c.bottom = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const j = ny * width + nx;
          if (mask[j] && !seen[j]) {
            seen[j] = 1;
            stack[top++] = j;
          }
        }
      }
    }
    out.push(c);
  }
  return out;
}

/**
 * How much of a patch is print: pixels well darker than its paper, plus the holes the patch
 * closes around (a QR code, a logo), as a share of the whole patch.
 */
function inkShare(c: Component, v: Float32Array, width: number): number {
  const levels = Float32Array.from(c.pixels, (i) => v[i]!).sort();
  const paper = levels[Math.floor(levels.length * 0.75)]!;
  let ink = 0;
  for (const level of levels) if (level < paper * 0.7) ink++;
  // Holes: pixels inside the patch's box that can't reach the box's edge without crossing it.
  const bw = c.right - c.left + 1;
  const bh = c.bottom - c.top + 1;
  const state = new Uint8Array(bw * bh); // 1 the patch, 2 outside it
  for (const i of c.pixels) state[(Math.floor(i / width) - c.top) * bw + ((i % width) - c.left)] = 1;
  const stack: number[] = [];
  const reach = (j: number) => {
    if (state[j] === 0) {
      state[j] = 2;
      stack.push(j);
    }
  };
  for (let x = 0; x < bw; x++) (reach(x), reach((bh - 1) * bw + x));
  for (let y = 0; y < bh; y++) (reach(y * bw), reach(y * bw + bw - 1));
  while (stack.length > 0) {
    const j = stack.pop()!;
    const x = j % bw;
    if (x > 0) reach(j - 1);
    if (x < bw - 1) reach(j + 1);
    if (j >= bw) reach(j - bw);
    if (j < bw * (bh - 1)) reach(j + bw);
  }
  let holes = 0;
  for (const s of state) if (s === 0) holes++;
  return (ink + holes) / (c.size + holes);
}

function percentile(values: Float32Array, p: number): number {
  const counts = new Uint32Array(256);
  for (const value of values) counts[Math.min(255, Math.max(0, Math.round(value)))]!++;
  const target = p * values.length;
  let seen = 0;
  for (let i = 0; i < 256; i++) {
    seen += counts[i]!;
    if (seen >= target) return i;
  }
  return 255;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  return sorted.length % 2 ? sorted[Math.floor(mid)]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
