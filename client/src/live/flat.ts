import type { Region } from "../ocr/image";
import type { Word } from "../ocr/locate";
import { at, type Plane } from "./plane";

/**
 * Invoices arrive folded and creased, so a line of print can run level on one side of a fold and
 * climb on the other. The words already read show how the lines lean across the page, and the page
 * is drawn again with every line level. A flat page comes out as it was.
 */
export interface Bend {
  /** How far down a line has moved by each column, for each row of the grid, in page widths. */
  drop: Float32Array;
}

const COLS = 10;
const ROWS = 5;
/** Letters that hang below the line, or marks that sit off it, say nothing about where the line is. */
const HANGS = /[gjpqyQ]|[^A-Za-z0-9]/;

export function bendOf(lines: Word[][], shape: number): Bend | null {
  const leans: number[][] = Array.from({ length: COLS * ROWS }, () => []);
  for (const line of lines) {
    const level = line.filter((w) => (w.confidence ?? 0) > 50 && w.text.length >= 2 && !HANGS.test(w.text));
    for (let i = 0; i < level.length; i++) {
      for (let j = i + 1; j < level.length; j++) {
        const [a, b] = [level[i]!, level[j]!];
        const across = b.x + b.w / 2 - a.x - a.w / 2;
        if (across < 0.05 || across > 0.24) continue;
        const lean = ((b.y + b.h - a.y - a.h) * shape) / across;
        if (Math.abs(lean) > 0.2) continue;
        const col = Math.min(COLS - 1, Math.floor(((a.x + a.w / 2 + b.x + b.w / 2) / 2) * COLS));
        const row = Math.min(ROWS - 1, Math.max(0, Math.floor(((a.y + b.y) / 2) * ROWS)));
        leans[row * COLS + col]!.push(lean);
      }
    }
  }
  if (leans.flat().length < 30) return null;
  const middle = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1]!;
  // Each cell takes the middle lean of itself and its neighbours, wider until there are enough to trust.
  const lean = new Float32Array(COLS * ROWS);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      for (let reach = 0; reach < COLS; reach++) {
        const near: number[] = [];
        for (let rr = r - Math.ceil(reach / 2); rr <= r + Math.ceil(reach / 2); rr++) {
          for (let cc = c - reach; cc <= c + reach; cc++) if (rr >= 0 && rr < ROWS && cc >= 0 && cc < COLS) near.push(...leans[rr * COLS + cc]!);
        }
        if (near.length < 7) continue;
        lean[r * COLS + c] = middle(near);
        break;
      }
    }
  }
  // Added up from the left edge, the leans give each line's height at every column.
  const drop = new Float32Array((COLS + 1) * ROWS);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) drop[r * (COLS + 1) + c + 1] = drop[r * (COLS + 1) + c]! + lean[r * COLS + c]! / COLS;
    // Measured from the middle column, so a line keeps its place on the page.
    const centre = drop[r * (COLS + 1) + (COLS >> 1)]!;
    for (let c = 0; c <= COLS; c++) drop[r * (COLS + 1) + c]! -= centre;
  }
  return { drop };
}

/** How far down the print at this level spot really is, in page widths. */
export function dropAt(bend: Bend | null, x: number, y: number, shape: number): number {
  if (!bend) return 0;
  const cx = Math.min(COLS - 1e-6, Math.max(0, x * COLS));
  const cy = Math.min(ROWS - 1 - 1e-6, Math.max(0, (y / shape) * ROWS - 0.5));
  const [c, r] = [Math.floor(cx), Math.floor(cy)];
  const [fx, fy] = [cx - c, cy - r];
  const i = r * (COLS + 1) + c;
  const d = bend.drop;
  return (d[i]! * (1 - fx) + d[i + 1]! * fx) * (1 - fy) + (d[i + COLS + 1]! * (1 - fx) + d[i + COLS + 2]! * fx) * fy;
}

/** Draws one part of the page level and square-on, from a picture taken at any angle. */
export function flatten(picture: HTMLCanvasElement, toPicture: Plane, area: Region, width: number, bend: Bend | null, shape: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  const k = width / (area.right - area.left);
  const [w, h] = [Math.max(1, Math.round(width)), Math.max(1, Math.round(k * (area.bottom - area.top)))];
  [canvas.width, canvas.height] = [w, h];
  const pen = canvas.getContext("2d", { willReadFrequently: true })!;

  // Only the part of the picture that is needed is copied out: a whole one is 33 MB.
  const STEP = 16;
  const [gw, gh] = [Math.ceil(w / STEP) + 1, Math.ceil(h / STEP) + 1];
  const [gx, gy] = [new Float32Array(gw * gh), new Float32Array(gw * gh)];
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let r = 0; r < gh; r++) {
    for (let c = 0; c < gw; c++) {
      const [x, y] = [area.left + (c * STEP) / k, area.top + (r * STEP) / k];
      const [px, py] = at(toPicture, x, y + dropAt(bend, x, y, shape));
      gx[r * gw + c] = px;
      gy[r * gw + c] = py;
      [x0, x1, y0, y1] = [Math.min(x0, px), Math.max(x1, px), Math.min(y0, py), Math.max(y1, py)];
    }
  }
  const left = Math.max(0, Math.floor(x0) - 1);
  const top = Math.max(0, Math.floor(y0) - 1);
  const sw = Math.min(picture.width, Math.ceil(x1) + 2) - left;
  const sh = Math.min(picture.height, Math.ceil(y1) + 2) - top;
  if (sw < 2 || sh < 2) return canvas;
  const from = new Uint32Array(picture.getContext("2d", { willReadFrequently: true })!.getImageData(left, top, sw, sh).data.buffer);
  const image = pen.createImageData(w, h);
  const to = new Uint32Array(image.data.buffer);
  for (let y = 0; y < h; y++) {
    const r = Math.floor(y / STEP);
    const fy = (y % STEP) / STEP;
    for (let c = 0; c < gw - 1; c++) {
      const i = r * gw + c;
      // Between grid points the way across is a straight line.
      const ax = gx[i]! * (1 - fy) + gx[i + gw]! * fy;
      const ay = gy[i]! * (1 - fy) + gy[i + gw]! * fy;
      const stepX = (gx[i + 1]! * (1 - fy) + gx[i + gw + 1]! * fy - ax) / STEP;
      const stepY = (gy[i + 1]! * (1 - fy) + gy[i + gw + 1]! * fy - ay) / STEP;
      const end = Math.min(w, (c + 1) * STEP);
      for (let x = c * STEP, n = 0; x < end; x++, n++) {
        const px = ax + stepX * n - left;
        const py = ay + stepY * n - top;
        const [ix, iy] = [px | 0, py | 0];
        if (px < 0 || py < 0 || ix >= sw - 1 || iy >= sh - 1) {
          to[y * w + x] = 0xffffffff;
          continue;
        }
        const u = ((px - ix) * 256) | 0;
        const v = ((py - iy) * 256) | 0;
        const s = iy * sw + ix;
        const [p, q, m, o] = [from[s]!, from[s + 1]!, from[s + sw]!, from[s + sw + 1]!];
        const [wp, wq, wm, wo] = [(256 - u) * (256 - v), u * (256 - v), (256 - u) * v, u * v];
        const red = ((p & 255) * wp + (q & 255) * wq + (m & 255) * wm + (o & 255) * wo) >>> 16;
        const green = (((p >>> 8) & 255) * wp + ((q >>> 8) & 255) * wq + ((m >>> 8) & 255) * wm + ((o >>> 8) & 255) * wo) >>> 16;
        const blue = (((p >>> 16) & 255) * wp + ((q >>> 16) & 255) * wq + ((m >>> 16) & 255) * wm + ((o >>> 16) & 255) * wo) >>> 16;
        to[y * w + x] = 0xff000000 | (blue << 16) | (green << 8) | red;
      }
    }
  }
  pen.putImageData(image, 0, 0);
  return canvas;
}
