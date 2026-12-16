/**
 * Finds the product labels on a stack of boxes by their shape: white, low-colour rectangles of
 * about the same size, standing out from cardboard. It reads nothing, so it still works when
 * a label is blurred, small or washed out by glare. One label is taken to mean one box.
 *
 * Takes RGBA pixels of a photo already scaled down to about 900 pixels on its long side.
 */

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
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4]!;
    const g = rgba[i * 4 + 1]!;
    const b = rgba[i * 4 + 2]!;
    const max = Math.max(r, g, b);
    v[i] = max;
    s[i] = max === 0 ? 0 : ((max - Math.min(r, g, b)) / max) * 255;
  }
  // "White" means less coloured than most of the photo, which is mostly cardboard, so a warm
  // or cool light doesn't change the answer.
  const maxColour = Math.max(50, percentile(s, 0.5) * 0.75);

  // Brightness is judged two ways, against the brightest part of the whole photo and against the
  // brightest part nearby. The first misses labels in a deep shadow; the second can be fooled by
  // a strongly tinted light. Neither finds a label that isn't there, so the larger count is kept.
  const whole = percentile(v, 0.98);
  const global = shapes(width, height, (i) => v[i]! >= whole * 0.82 && s[i]! <= maxColour);
  const nearby = localWhite(v, width, height);
  const local = shapes(width, height, (i) => v[i]! >= nearby[i]! * 0.82 && s[i]! <= maxColour);
  return local.length > global.length ? local : global;
}

function shapes(width: number, height: number, isWhite: (i: number) => boolean): LabelRect[] {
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
    if (c.size < 0.002 * area || c.size > 0.12 * area) continue;
    const fit = tightestRectangle(c.pixels, width);
    if (c.size / fit.area < 0.7) continue;
    if (fit.long / fit.short > 4) continue;
    found.push({ rect: { x: c.left / width, y: c.top / height, w: boxW / width, h: boxH / height, angle: fit.angle }, size: c.size });
  }
  if (found.length === 0) return [];
  // The labels on one stack are about the same size; something much bigger or smaller is not one.
  const typical = median(found.map((f) => f.size));
  const labels = found.filter((f) => f.size >= 0.4 * typical && f.size <= 2.5 * typical).map((f) => f.rect);
  // Numbered row by row, left to right, the way a person counts a stack.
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

/** Dilation (keep = 1) or erosion (keep = 0) of a 0/1 mask with a square window. */
function morph(mask: Uint8Array, width: number, height: number, size: number, keep: 0 | 1): Uint8Array {
  const r = Math.floor(size / 2);
  const run = (src: Uint8Array, horizontal: boolean) => {
    const dst = new Uint8Array(src.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let hit = 1 - keep;
        for (let d = -r; d <= r && hit !== keep; d++) {
          const xx = horizontal ? x + d : x;
          const yy = horizontal ? y : y + d;
          // Outside the photo counts as unchanged, so labels at the edge aren't eaten away.
          const value = xx < 0 || yy < 0 || xx >= width || yy >= height ? src[y * width + x]! : src[yy * width + xx]!;
          if (value === keep) hit = keep;
        }
        dst[y * width + x] = hit;
      }
    }
    return dst;
  };
  return run(run(mask, true), false);
}

/** The smallest rectangle around the pixels at any angle, tried every 2 degrees. */
function tightestRectangle(pixels: number[], width: number): { area: number; long: number; short: number; angle: number } {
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
