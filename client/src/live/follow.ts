import { agree, at, back, fit, flatAt, sizeAt, chain, type Pair, type Plane } from "./plane";

/**
 * Follows the paper from one camera picture to the next, so that a box drawn on a value stays on
 * it while the phone moves. About a hundred small patches of print are remembered from one picture
 * and looked for in each new one, close to where they are expected.
 */
export interface Grey {
  data: Uint8Array;
  width: number;
  height: number;
}

export function greyOf(rgba: Uint8ClampedArray, width: number, height: number): Grey {
  const data = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < data.length; i++, p += 4) data[i] = (rgba[p]! * 77 + rgba[p + 1]! * 150 + rgba[p + 2]! * 29) >> 8;
  return { data, width, height };
}

function halve(g: Grey): Grey {
  const width = g.width >> 1;
  const height = g.height >> 1;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = 2 * y * g.width + 2 * x;
      data[y * width + x] = (g.data[i]! + g.data[i + 1]! + g.data[i + g.width]! + g.data[i + g.width + 1]!) >> 2;
    }
  }
  return { data, width, height };
}

/** The picture at full, half, quarter and eighth size. */
type Sizes = [Grey, Grey, Grey, Grey];
const sizesOf = (g: Grey): Sizes => {
  const half = halve(g);
  const quarter = halve(half);
  return [g, half, quarter, halve(quarter)];
};

/** How far the whole picture shifted, in full-size pixels. Tried at every shift up to a third of the picture. */
function shift(before: Sizes, after: Sizes): [number, number] {
  let best: [number, number] = [0, 0];
  for (const level of [3, 2] as const) {
    const [a, b] = [before[level], after[level]];
    const range = level === 3 ? Math.round(Math.max(a.width, a.height) * 0.3) : 2;
    const [cx, cy] = level === 3 ? [0, 0] : [best[0] * 2, best[1] * 2];
    let least = Infinity;
    for (let dy = cy - range; dy <= cy + range; dy++) {
      for (let dx = cx - range; dx <= cx + range; dx++) {
        if (Math.abs(dx) > a.width * 0.6 || Math.abs(dy) > a.height * 0.6) continue;
        const [x0, x1, y0, y1] = [Math.max(0, -dx), Math.min(a.width, a.width - dx), Math.max(0, -dy), Math.min(a.height, a.height - dy)];
        let sum = 0;
        let n = 0;
        for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) (sum += Math.abs(b.data[(y + dy) * b.width + x + dx]! - a.data[y * a.width + x]!)), n++;
        // A small lean towards staying put settles plain areas, which match at any shift.
        const cost = sum / n + Math.hypot(dx, dy) * 0.02;
        if (cost < least) (least = cost), (best = [dx, dy]);
      }
    }
  }
  return [best[0] * 4, best[1] * 4];
}

const CELL = 16;
const MOST = 90;
/** Half the width of a patch. */
const REACH = 5;
const SIDE = REACH * 2 + 1;

/** Spots with detail in both directions, spread over the picture: those can't slide along a ruled line. */
function spots(g: Grey): [number, number][] {
  const found: { x: number; y: number; score: number }[] = [];
  const { data, width: w, height: h } = g;
  for (let cy = CELL; cy < h - CELL * 2; cy += CELL) {
    for (let cx = CELL; cx < w - CELL * 2; cx += CELL) {
      let best = { x: 0, y: 0, score: 0 };
      for (let y = cy; y < cy + CELL; y += 3) {
        for (let x = cx; x < cx + CELL; x += 3) {
          let [xx, yy, xy] = [0, 0, 0];
          for (let v = -3; v <= 3; v++) {
            for (let u = -3; u <= 3; u++) {
              const i = (y + v) * w + x + u;
              const dx = data[i + 1]! - data[i - 1]!;
              const dy = data[i + w]! - data[i - w]!;
              xx += dx * dx;
              yy += dy * dy;
              xy += dx * dy;
            }
          }
          const score = (xx + yy - Math.sqrt((xx - yy) ** 2 + 4 * xy * xy)) / 2;
          if (score > best.score) best = { x, y, score };
        }
      }
      if (best.score > 2500) found.push(best);
    }
  }
  return found
    .sort((a, b) => b.score - a.score)
    .slice(0, MOST)
    .map((p) => [p.x, p.y]);
}

/** Finds where a patch went, near (px, py), or null when nothing there looks like it. Positions are for this size. */
function seek(patch: Float32Array, g: Grey, px: number, py: number, range: number, least: number): [number, number] | null {
  let mean = 0;
  for (const v of patch) mean += v;
  mean /= patch.length;
  let energy = 0;
  for (const v of patch) energy += (v - mean) ** 2;
  if (energy < 400) return null;
  const [ox, oy] = [Math.round(px), Math.round(py)];
  let best: [number, number] | null = null;
  let top = least;
  for (let y = oy - range; y <= oy + range; y++) {
    if (y < REACH || y >= g.height - REACH) continue;
    for (let x = ox - range; x <= ox + range; x++) {
      if (x < REACH || x >= g.width - REACH) continue;
      let [sum, squares, cross] = [0, 0, 0];
      for (let v = -REACH, k = 0; v <= REACH; v++) {
        let i = (y + v) * g.width + x - REACH;
        for (let u = 0; u < SIDE; u++, k++, i++) {
          const value = g.data[i]!;
          sum += value;
          squares += value * value;
          cross += value * patch[k]!;
        }
      }
      const n = patch.length;
      const like = (cross - sum * mean) / Math.sqrt(energy * Math.max(1, squares - (sum * sum) / n));
      if (like > top) (top = like), (best = [x, y]);
    }
  }
  return best;
}

/** The remembered patch as it should look now: turned, stretched and sized by the expected matrix. */
function expected(key: Sizes, toKey: Plane, level: number, x: number, y: number, out: Float32Array): boolean {
  const full = 1 << level;
  const [a, b, c, d, e, f] = flatAt(toKey, x * full, y * full);
  const scale = Math.sqrt(Math.abs(a * d - b * c)) * full;
  const from = Math.min(3, Math.max(0, Math.round(Math.log2(scale)))) as 0 | 1 | 2 | 3;
  const g = key[from];
  const shrink = 1 / (1 << from);
  for (let v = -REACH, k = 0; v <= REACH; v++) {
    for (let u = -REACH; u <= REACH; u++, k++) {
      const [X, Y] = [(x + u) * full, (y + v) * full];
      const sx = (a * X + c * Y + e) * shrink;
      const sy = (b * X + d * Y + f) * shrink;
      const [ix, iy] = [Math.floor(sx), Math.floor(sy)];
      if (ix < 0 || iy < 0 || ix >= g.width - 1 || iy >= g.height - 1) return false;
      const [fx, fy] = [sx - ix, sy - iy];
      const i = iy * g.width + ix;
      out[k] = (g.data[i]! * (1 - fx) + g.data[i + 1]! * fx) * (1 - fy) + (g.data[i + g.width]! * (1 - fx) + g.data[i + g.width + 1]! * fx) * fy;
    }
  }
  return true;
}

export interface Followed {
  /** From the remembered picture to this one, in pixels of the small picture. */
  plane: Plane;
  /** False while the paper can't be found: the last known place is kept. */
  held: boolean;
  /** How far the picture moved since the last one, as a share of its width. */
  moved: number;
}

export class Follower {
  private key: Sizes;
  private keySpots: [number, number][];
  private last: Sizes;
  private plane: Plane;
  /** What happened before the remembered picture was last replaced. */
  private before: Plane;

  constructor(first: Grey) {
    this.key = this.last = sizesOf(first);
    this.keySpots = spots(first);
    this.plane = this.before = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }

  add(next: Grey): Followed {
    const now = sizesOf(next);
    const [dx, dy] = shift(this.last, now);
    this.last = now;
    const guess = chain([1, 0, dx, 0, 1, dy, 0, 0, 1], this.plane);
    // A quick move is tried from where the shift says and, if that fails, from where it was.
    const found = this.match(now, guess) ?? (Math.hypot(dx, dy) > 4 ? this.match(now, this.plane) : null);
    const middle: [number, number] = [next.width / 2, next.height / 2];
    if (!found) {
      // Too blurred or too fast to match. The rough shift is still added up, so that the paper is
      // looked for in the right place once the picture is clear again.
      this.plane = guess;
      return { plane: chain(this.plane, this.before), held: false, moved: 1 };
    }
    const [ox, oy] = at(back(this.plane), ...middle);
    const [nx, ny] = at(found.plane, ox, oy);
    const moved = Math.hypot(nx - middle[0], ny - middle[1]) / next.width + Math.abs(Math.log(sizeAt(found.plane, ox, oy) / (sizeAt(this.plane, ox, oy) || 1))) / 2;
    this.plane = found.plane;
    const whole = chain(this.plane, this.before);
    // Far from the remembered picture, a new one is remembered: old patches are out of view or the wrong size.
    const size = sizeAt(this.plane, ox, oy);
    if (moved < 0.03 && (found.kept < 30 || size > 1.7 || size < 0.6)) {
      const fresh = spots(next);
      if (fresh.length >= 25) {
        this.before = whole;
        this.key = now;
        this.keySpots = fresh;
        this.plane = [1, 0, 0, 0, 1, 0, 0, 0, 1];
      }
    }
    return { plane: whole, held: true, moved };
  }

  private match(now: Sizes, guess: Plane): { plane: Plane; kept: number } | null {
    const patch = new Float32Array(SIDE * SIDE);
    let plane = guess;
    let kept: Pair[] = [];
    // Coarse to fine: each size starts from what the one before it settled on.
    for (const [level, range] of [[2, 3], [1, 3], [0, 2]] as const) {
      const g = now[level];
      const full = 1 << level;
      const toKey = back(plane);
      const pairs: Pair[] = [];
      for (const [kx, ky] of this.keySpots) {
        const [fx, fy] = at(plane, kx, ky);
        const [x, y] = [Math.round(fx / full), Math.round(fy / full)];
        if (x < REACH || y < REACH || x >= g.width - REACH || y >= g.height - REACH) continue;
        if (!expected(this.key, toKey, level, x, y, patch)) continue;
        const there = seek(patch, g, x, y, range, 0.62);
        if (!there) continue;
        // The patch was cut around the rounded place, so the difference is what's added to the exact one.
        pairs.push([kx, ky, fx + (there[0] - x) * full, fy + (there[1] - y) * full]);
      }
      const most = agree(pairs, 1.2 * full + 0.8, 12);
      if (!most || most.kept.length < pairs.length * 0.4) return null;
      plane = most.plane;
      kept = most.kept;
    }
    // Bunched up in one corner, the points can't say anything about perspective.
    const spread = (k: 2 | 3) => Math.max(...kept.map((p) => p[k])) - Math.min(...kept.map((p) => p[k]));
    if (spread(2) * spread(3) < now[0].width * now[0].height * 0.12) plane = fit(kept, false) ?? plane;
    return { plane, kept: kept.length };
  }
}
