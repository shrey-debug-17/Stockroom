/**
 * The warehouse layout used to draw the 3D view: aisles of racks, each with shelves of bins, and
 * which product is drawn in which bin. It only places products in the picture. Stock itself is
 * counted from receipts and doesn't depend on it.
 *
 * Racks are named by aisle letter and number ("A01"). Shelves are counted from the floor, bins
 * from the left. A bin holds one product.
 */

export interface LayoutSize {
  aisles: number;
  racksPerAisle: number;
  shelvesPerRack: number;
  binsPerShelf: number;
}

export interface Placement {
  productKey: string;
  rack: string;
  shelf: number;
  bin: number;
}

export const LIMITS: LayoutSize = { aisles: 26, racksPerAisle: 50, shelvesPerRack: 10, binsPerShelf: 20 };
const START: LayoutSize = { aisles: 3, racksPerAisle: 4, shelvesPerRack: 5, binsPerShelf: 4 };

export const rackCode = (aisle: number, index: number) => `${String.fromCharCode(65 + aisle)}${String(index + 1).padStart(2, "0")}`;
export const binName = (p: { rack: string; shelf: number; bin: number }) => `${p.rack}-${p.shelf}-${p.bin}`;
export const capacity = (s: LayoutSize) => s.aisles * s.racksPerAisle * s.shelvesPerRack * s.binsPerShelf;

export function rackCodes(size: LayoutSize): string[] {
  const codes: string[] = [];
  for (let a = 0; a < size.aisles; a++) for (let r = 0; r < size.racksPerAisle; r++) codes.push(rackCode(a, r));
  return codes;
}

/** Every bin, in the order a person walks them: rack by rack along each aisle, shelf by shelf, left to right. */
export function binsOf(size: LayoutSize): { rack: string; shelf: number; bin: number }[] {
  const bins: { rack: string; shelf: number; bin: number }[] = [];
  for (const rack of rackCodes(size)) {
    for (let shelf = 1; shelf <= size.shelvesPerRack; shelf++) for (let bin = 1; bin <= size.binsPerShelf; bin++) bins.push({ rack, shelf, bin });
  }
  return bins;
}

/** A layout with room to spare: half as many bins again as there are products. */
export function suggestSize(products: number): LayoutSize {
  const size = { ...START };
  while (capacity(size) < products * 1.5) grow(size);
  return size;
}

/** One more aisle, or longer aisles once every letter is used. */
function grow(size: LayoutSize): void {
  if (size.aisles < LIMITS.aisles) size.aisles++;
  else if (size.racksPerAisle < LIMITS.racksPerAisle) size.racksPerAisle++;
  else throw new Error("The warehouse layout is full.");
}

export function fitsLayout(size: LayoutSize, p: { rack: string; shelf: number; bin: number }): boolean {
  return rackCodes(size).includes(p.rack) && Number.isInteger(p.shelf) && p.shelf >= 1 && p.shelf <= size.shelvesPerRack && Number.isInteger(p.bin) && p.bin >= 1 && p.bin <= size.binsPerShelf;
}

/**
 * Gives every product a bin. Products that already have one keep it. New ones go next to the same
 * supplier's products when there's room, so a rack tends to hold one supplier's goods, otherwise
 * in the first empty bin. When every bin is taken the layout grows by an aisle.
 */
export function placeAll(
  start: LayoutSize,
  products: { key: string; supplierKey: string; code: string }[],
  existing: Placement[],
): { size: LayoutSize; placements: Placement[]; grown: boolean } {
  const size = { ...start };
  const known = new Map(products.map((p) => [p.key, p]));
  const taken = new Set<string>();
  const placements: Placement[] = [];
  for (const p of existing) {
    if (!known.has(p.productKey) || placements.some((q) => q.productKey === p.productKey)) continue;
    if (!fitsLayout(size, p) || taken.has(binName(p))) continue;
    taken.add(binName(p));
    placements.push({ productKey: p.productKey, rack: p.rack, shelf: p.shelf, bin: p.bin });
  }
  const placed = new Set(placements.map((p) => p.productKey));
  // Suppliers already on the racks go first, so their new products can sit next to their others.
  const present = new Set(placements.map((p) => known.get(p.productKey)!.supplierKey));
  const waiting = products
    .filter((p) => !placed.has(p.key))
    .sort(
      (a, b) =>
        Number(!present.has(a.supplierKey)) - Number(!present.has(b.supplierKey)) ||
        a.supplierKey.localeCompare(b.supplierKey) ||
        a.code.localeCompare(b.code) ||
        a.key.localeCompare(b.key),
    );

  let bins = binsOf(size);
  let grown = false;
  const index = new Map(bins.map((b, i) => [binName(b), i]));
  const supplierOf = (productKey: string) => known.get(productKey)?.supplierKey;
  for (const product of waiting) {
    // Just after the last bin holding this supplier's goods, if there is one.
    let from = 0;
    for (const p of placements) if (supplierOf(p.productKey) === product.supplierKey) from = Math.max(from, (index.get(binName(p)) ?? -1) + 1);
    let free = bins.findIndex((b, i) => i >= from && !taken.has(binName(b)));
    if (free < 0) free = bins.findIndex((b) => !taken.has(binName(b)));
    while (free < 0) {
      grow(size);
      grown = true;
      bins = binsOf(size);
      bins.forEach((b, i) => index.set(binName(b), i));
      free = bins.findIndex((b) => !taken.has(binName(b)));
    }
    const bin = bins[free]!;
    taken.add(binName(bin));
    placements.push({ productKey: product.key, ...bin });
  }
  return { size, placements, grown };
}
