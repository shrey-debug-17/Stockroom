/** Quantities carry at most three decimals (metres, kilograms); this also removes float noise. */
export function roundQty(value: number): number {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

/** Products are always counted in this unit, on invoices and on receipts. */
export const UNIT = "units";

const UNIT_WORDS: Record<string, string> = {
  unit: "units", units: "units", unis: "units", unlts: "units", un1ts: "units",
  ea: "units", each: "units", no: "units", nos: "units", n0s: "units",
  pc: "units", pcs: "units", pce: "units", piece: "units", pieces: "units",
  set: "sets", sets: "sets", pair: "pairs", pairs: "pairs", prs: "pairs",
  box: "boxes", boxes: "boxes", bx: "boxes", pkt: "packets", pkts: "packets", packet: "packets", packets: "packets",
  roll: "rolls", rolls: "rolls", coil: "coils", coils: "coils",
  m: "m", mtr: "m", mtrs: "m", meter: "m", meters: "m", metre: "m", metres: "m",
  kg: "kg", kgs: "kg", kilogram: "kg", kilograms: "kg",
  g: "g", gm: "g", gms: "g", l: "l", ltr: "l", ltrs: "l", litre: "l", litres: "l",
};

/**
 * Reads a printed unit. EA, Nos, Pcs and Units all mean single units. Anything else, such as
 * "Box", keeps its own name so it is never mistaken for a number of units.
 */
export function normaliseUnit(raw: string): string {
  const word = raw.trim().toLowerCase().replace(/\.+$/, "");
  return UNIT_WORDS[word] ?? word;
}

/** Spellings that OCR text may contain, longest first so `units` wins over `unit`. */
export const COUNT_UNIT_PATTERN =
  "units?|unis|unlts|un1ts|each|ea|n[o0]s|pcs|pce?|pieces?|sets?|pairs?|prs|box(?:es)?|bx|pkts?|packets?|rolls?|coils?|mtrs?|met(?:er|re)s?|kgs?";

export type PerBoxSource = "printed" | "assumed" | "entered";

/**
 * How a product arrives. Boxes are counted from their labels in the photo. Bags (or loose
 * pieces) can't be: a photo of one bag shows several stickers and the cartons behind it, so
 * the receiver counts them and the app suggests nothing.
 */
export type Packing = "boxes" | "bags";

export interface ReceiptQuantity {
  unitsPerBox: number;
  /** Where unitsPerBox came from. "assumed" must always be shown to the receiver. */
  perBoxSource: PerBoxSource;
  boxes: number;
  total: number;
}

/** Suggested total: units in one box times the number of boxes. */
export function suggestTotal(unitsPerBox: number, boxes: number): number {
  return roundQty(unitsPerBox * boxes);
}

/**
 * With no readable quantity in units on the label, one unit per box is assumed and marked.
 * A quantity printed in something else ("5 SETS") is not converted, because that is a guess.
 */
export function quantityFromLabel(printed: { quantity: number; unit: string | null } | null, boxes = 1): ReceiptQuantity {
  const inUnits = printed !== null && (printed.unit === null || normaliseUnit(printed.unit) === UNIT);
  const unitsPerBox = inUnits ? printed.quantity : 1;
  return {
    unitsPerBox,
    perBoxSource: inUnits ? "printed" : "assumed",
    boxes,
    total: suggestTotal(unitsPerBox, boxes),
  };
}
