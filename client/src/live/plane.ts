/**
 * Flat paper seen by a moving camera: a point on the paper and the same point in the picture are
 * related by a 3×3 matrix (a homography), kept here as nine numbers, row by row.
 */
export type Plane = readonly number[];
/** x, y on one side and X, Y on the other. */
export type Pair = readonly [x: number, y: number, X: number, Y: number];

export const SAME: Plane = [1, 0, 0, 0, 1, 0, 0, 0, 1];

export function at(m: Plane, x: number, y: number): [number, number] {
  const w = m[6]! * x + m[7]! * y + m[8]!;
  return [(m[0]! * x + m[1]! * y + m[2]!) / w, (m[3]! * x + m[4]! * y + m[5]!) / w];
}

/** First `b`, then `a`. */
export function chain(a: Plane, b: Plane): Plane {
  const out: number[] = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out.push(a[r * 3]! * b[c]! + a[r * 3 + 1]! * b[3 + c]! + a[r * 3 + 2]! * b[6 + c]!);
  return out.map((v) => v / (out[8] || 1));
}

export function back(m: Plane): Plane {
  const [a, b, c, d, e, f, g, h, i] = m as [number, number, number, number, number, number, number, number, number];
  const A = e * i - f * h;
  const B = f * g - d * i;
  const C = d * h - e * g;
  const det = a * A + b * B + c * C || 1e-12;
  const out = [A, c * h - b * i, b * f - c * e, B, a * i - c * g, c * d - a * f, C, b * g - a * h, a * e - b * d].map((v) => v / det);
  return out.map((v) => v / (out[8] || 1));
}

/** The matrix near one point without its perspective, as [a, b, c, d, e, f] for canvas setTransform. */
export function flatAt(m: Plane, x: number, y: number): [number, number, number, number, number, number] {
  const w = m[6]! * x + m[7]! * y + m[8]!;
  const [X, Y] = at(m, x, y);
  const a = (m[0]! - m[6]! * X) / w;
  const c = (m[1]! - m[7]! * X) / w;
  const b = (m[3]! - m[6]! * Y) / w;
  const d = (m[4]! - m[7]! * Y) / w;
  return [a, b, c, d, X - a * x - c * y, Y - b * x - d * y];
}

/** How many times larger things are drawn at a point. */
export function sizeAt(m: Plane, x: number, y: number): number {
  const [a, b, c, d] = flatAt(m, x, y);
  return Math.sqrt(Math.abs(a * d - b * c));
}

/** Solves a set of equations, or null when they don't settle on one answer. */
function solve(rows: number[][], size: number): number[] | null {
  for (let i = 0; i < size; i++) {
    let best = i;
    for (let r = i + 1; r < size; r++) if (Math.abs(rows[r]![i]!) > Math.abs(rows[best]![i]!)) best = r;
    [rows[i], rows[best]] = [rows[best]!, rows[i]!];
    const pivot = rows[i]![i]!;
    if (Math.abs(pivot) < 1e-10) return null;
    for (let r = 0; r < size; r++) {
      if (r === i) continue;
      const k = rows[r]![i]! / pivot;
      if (k) for (let c = i; c <= size; c++) rows[r]![c]! -= k * rows[i]![c]!;
    }
  }
  return rows.slice(0, size).map((r, i) => r[size]! / r[i]!);
}

/** The best matrix for a set of pairs: with perspective, or without it when the pairs are few or close together. */
export function fit(pairs: readonly Pair[], perspective: boolean): Plane | null {
  const size = perspective ? 8 : 6;
  if (pairs.length < size / 2) return null;
  // Centred and scaled first, or the sums lose their precision.
  const n = pairs.length;
  const mean = [0, 1, 2, 3].map((k) => pairs.reduce((t, p) => t + p[k]!, 0) / n) as [number, number, number, number];
  const spread = (i: number, j: number) => pairs.reduce((t, p) => t + Math.hypot(p[i]! - mean[i]!, p[j]! - mean[j]!), 0) / n || 1;
  const [s, S] = [spread(0, 1), spread(2, 3)];
  const sums = Array.from({ length: size }, () => new Array<number>(size + 1).fill(0));
  const add = (row: number[], value: number) => {
    for (let r = 0; r < size; r++) {
      if (!row[r]) continue;
      for (let c = 0; c < size; c++) sums[r]![c]! += row[r]! * row[c]!;
      sums[r]![size]! += row[r]! * value;
    }
  };
  for (const p of pairs) {
    const [x, y, X, Y] = [(p[0] - mean[0]) / s, (p[1] - mean[1]) / s, (p[2] - mean[2]) / S, (p[3] - mean[3]) / S];
    add(perspective ? [x, y, 1, 0, 0, 0, -x * X, -y * X] : [x, y, 1, 0, 0, 0], X);
    add(perspective ? [0, 0, 0, x, y, 1, -x * Y, -y * Y] : [0, 0, 0, x, y, 1], Y);
  }
  const v = solve(sums, size);
  if (!v) return null;
  const middle = [...v, ...(perspective ? [] : [0, 0]), 1];
  return chain([S, 0, mean[2], 0, S, mean[3], 0, 0, 1], chain(middle, [1 / s, 0, -mean[0] / s, 0, 1 / s, -mean[1] / s, 0, 0, 1]));
}

export const miss = (m: Plane, p: Pair): number => {
  const [X, Y] = at(m, p[0], p[1]);
  return Math.hypot(X - p[2], Y - p[3]);
};

/**
 * The matrix most pairs agree on, with the ones that don't left out: a word matched to the wrong
 * copy of itself, or a thumb over the paper. The draws are the same every time, so a result can be repeated.
 */
export function agree(pairs: readonly Pair[], within: number, least: number): { plane: Plane; kept: Pair[] } | null {
  if (pairs.length < Math.max(3, least)) return null;
  let seed = 7;
  const draw = () => (seed = (seed * 48271) % 2147483647) % pairs.length;
  let best: Pair[] = [];
  for (let i = 0; i < 90 && best.length < pairs.length * 0.95; i++) {
    const three = [pairs[draw()]!, pairs[draw()]!, pairs[draw()]!];
    const plane = fit(three, false);
    if (!plane || sizeAt(plane, three[0]![0], three[0]![1]) < 0.05) continue;
    const kept = pairs.filter((p) => miss(plane, p) < within * 1.6);
    if (kept.length > best.length) best = kept;
  }
  if (best.length < least) return null;
  let plane: Plane | null = null;
  // The draws ignore perspective, so on tilted paper they agree only in the middle. Each fit reaches further out.
  for (const reach of [3, 2, 1, 1]) {
    plane = fit(best, best.length >= 10) ?? fit(best, false);
    if (!plane) return null;
    const settled = plane;
    best = pairs.filter((p) => miss(settled, p) < within * reach);
    if (best.length < least) return null;
  }
  return { plane: plane!, kept: best };
}
