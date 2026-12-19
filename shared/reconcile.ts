import { roundQty } from "./quantity";

export interface Balance {
  ordered: number;
  received: number;
  pending: number;
  excess: number;
}

/** Received, pending and excess are kept apart: an excess never hides behind a negative pending. */
export function balanceOf(ordered: number, received: number): Balance {
  return {
    ordered: roundQty(ordered),
    received: roundQty(received),
    pending: roundQty(Math.max(ordered - received, 0)),
    excess: roundQty(Math.max(received - ordered, 0)),
  };
}

export interface CountedReceipt {
  invoiceLineId: string | null;
  status: "confirmed" | "voided";
  total: number;
  /** How the total was split over a product's lines. Missing on receipts made before splitting. */
  allocations?: { invoiceLineId: string; qty: number }[];
}

/** Only confirmed receipts count, and only against the exact line they were linked to. */
export function reconcile<L extends { id: string; orderedQty: number | null }>(
  lines: L[],
  receipts: CountedReceipt[],
): Map<string, Balance> {
  const received = new Map<string, number>();
  for (const r of receipts) {
    if (r.status !== "confirmed" || !r.invoiceLineId) continue;
    for (const part of r.allocations ?? [{ invoiceLineId: r.invoiceLineId, qty: r.total }]) {
      received.set(part.invoiceLineId, (received.get(part.invoiceLineId) ?? 0) + part.qty);
    }
  }
  return new Map(lines.map((l) => [l.id, balanceOf(l.orderedQty ?? 0, received.get(l.id) ?? 0)]));
}

export type Progress = "not-started" | "partial" | "complete" | "excess";

export function progressOf(balances: Balance[]): Progress {
  if (balances.some((b) => b.excess > 0)) return "excess";
  if (balances.length > 0 && balances.every((b) => b.pending === 0)) return "complete";
  return balances.some((b) => b.received > 0) ? "partial" : "not-started";
}

/** Characters OCR mixes up are folded together, so B/8 or O/0 slips still compare as close. */
export function looseCode(code: string): string {
  return code
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/[OQD]/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/Z/g, "2")
    .replace(/S/g, "5")
    .replace(/G/g, "6")
    .replace(/B/g, "8");
}

/**
 * Which stock item a received product adds to. A product is one item by its code, with look-alike
 * characters folded, so a model read as "E2B-SOBKNO4" and typed as "E2B-S08KN04" is one product
 * however it came in. A product with no code is known by its name. Empty when there is neither.
 */
export function stockKey(code: string, name: string): string {
  const folded = looseCode(code);
  if (folded) return `code:${folded}`;
  const named = name.toUpperCase().replace(/\s+/g, " ").trim();
  return named ? `name:${named}` : "";
}

/** Sticker text a phone may read as a product name, but never is one. */
const NOT_A_NAME = /not\s+for\s+(retail\s+)?sale|made\s+in\b|\blot\s*no|\bqty\b|\bmrp\b|\bbarcode\b|^[\W\d]*$/i;

/**
 * The code and name a received product is kept under in stock. The invoice line was typed by the
 * supplier, so it wins over the phone's reading of the box label: the label's code is kept only
 * when it is the line's product (the same code, the model in its description, or the same with
 * look-alike characters, then spelled as on the invoice). The name is the line's description
 * without its codes, unless that has no real word in it, then the label's name.
 */
export function stockIdentity(label: { code: string; name: string }, line: { productCode: string; description: string } | null): { code: string; name: string } {
  const labelName = NOT_A_NAME.test(label.name.trim()) ? "" : label.name.trim();
  if (!line) return { code: label.code, name: labelName };
  const matches = label.code !== "" && ["exact", "similar"].includes(compareLine(line, label.code));
  const first = line.description.trim().split(/\s+/)[0] ?? "";
  const model = /\d/.test(first) && /[A-Z]/i.test(first) && first.length >= 4 ? first : "";
  const code = matches ? (invoiceSpelling(line, label.code) ?? label.code) : line.productCode || model || label.code;
  const codes = new Set([code, line.productCode, model, label.code].map(looseCode).filter(Boolean));
  const described = line.description
    .split(/\s+/)
    .filter((word) => !codes.has(looseCode(word)))
    .join(" ")
    .trim();
  // The invoice's words win when they say what it is ("INVERTER 1.5KW"); a bare spec like "2M OMI"
  // loses to a readable name from the label.
  const says = /[a-z]{4}/i.test(described);
  return { code, name: says ? described : labelName || described };
}

/** The codes a received item is known by: the label's, the invoice line's, and the model that leads the line's description. */
export function codesOf(labelCode: string, lineCode: string, lineDescription: string): string[] {
  const model = lineDescription.trim().split(/\s+/)[0] ?? "";
  const fold = (c: string) => looseCode(c);
  // A model is only taken from the description when it looks like a code, with a digit in it.
  const candidates = [labelCode, lineCode, /\d/.test(model) && model.length >= 4 ? model : ""];
  return [...new Set(candidates.map(fold).filter((c) => c.length >= 3))];
}

export type CodeMatch = "exact" | "similar" | "different" | "unknown";

export function compareCodes(a: string, b: string): CodeMatch {
  const strict = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!strict(a) || !strict(b)) return "unknown";
  if (strict(a) === strict(b)) return "exact";
  return looseCode(a) === looseCode(b) ? "similar" : "different";
}

/**
 * How a label's product code matches an invoice line: by the line's code, or by the maker's model
 * number when the invoice gives its own item code and the model under it ("3G3M3231H" over
 * "3G3MX2-A4007-V2"). Labels carry the model.
 */
export function compareLine(line: { productCode: string; description: string }, code: string): CodeMatch {
  const byCode = compareCodes(line.productCode, code);
  if (byCode === "exact") return byCode;
  const strict = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const target = strict(code);
  const description = strict(line.description);
  if (target.length >= 6 && description.includes(target)) return "exact";
  const model = line.description.split(/\s+/)[0] ?? "";
  if (strict(model).length >= 6 && byCode !== "similar" && compareCodes(model, code) === "similar") return "similar";
  return byCode;
}

/**
 * The invoice's spelling of a code the phone misread by characters that look alike (O for 0,
 * B for 8, S for 5), or null when the code doesn't match the line that way. The invoice is typed,
 * so its spelling is the right one.
 */
export function invoiceSpelling(line: { productCode: string; description: string }, code: string): string | null {
  const strict = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (strict(code).length < 4) return null;
  const model = line.description.split(/\s+/)[0] ?? "";
  for (const candidate of [line.productCode, model]) {
    if (strict(candidate).length >= 4 && compareCodes(candidate, code) === "similar") return candidate;
  }
  return null;
}

/**
 * Invoice lines for the same product are received as one. Lines match on product code, ignoring
 * case and punctuation, or on description when there is no code. A line with neither stands alone.
 */
export function productKey(line: { id: string; productCode: string; description: string }): string {
  const code = line.productCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (code) return `code:${code}`;
  const description = line.description.toUpperCase().replace(/\s+/g, " ").trim();
  return description ? `description:${description}` : `line:${line.id}`;
}

export interface LineGroup<L> {
  key: string;
  /** The first line, which names the group when it is chosen. */
  id: string;
  lines: L[];
  productCode: string;
  description: string;
  balance: Balance;
}

/** One entry per product, in the order its first line appears, with the balances added up. */
export function groupLines<L extends { id: string; productCode: string; description: string; balance: Balance }>(lines: L[]): LineGroup<L>[] {
  const groups = new Map<string, LineGroup<L>>();
  for (const line of lines) {
    const key = productKey(line);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { key, id: line.id, lines: [line], productCode: line.productCode, description: line.description, balance: { ...line.balance } });
      continue;
    }
    group.lines.push(line);
    group.description ||= line.description;
    for (const k of ["ordered", "received", "pending", "excess"] as const) group.balance[k] = roundQty(group.balance[k] + line.balance[k]);
  }
  return [...groups.values()];
}

/**
 * The invoice product a read label belongs to, so the receiver only has to confirm. The label's
 * product code is tried first. When it matches no line exactly (one character misread), every
 * code printed anywhere on the label is tried: a seller's item code ("E2B 2076A") on an importer
 * sticker, or the maker's model number. A line is only chosen when exactly one fits.
 */
export function lineForLabel<G extends { id: string; productCode: string; description: string }>(
  groups: G[],
  productCode: string,
  labelText: string,
): string | null {
  const exact = groups.filter((g) => compareLine(g, productCode) === "exact");
  if (exact.length === 1) return exact[0]!.id;
  if (exact.length > 1) return null;
  const onLabel = looseCode(labelText);
  if (onLabel.length === 0) return null;
  const printed = groups.filter((g) =>
    [g.productCode, g.description.split(/\s+/)[0] ?? ""].some((code) => {
      const key = looseCode(code);
      return key.length >= 6 && onLabel.includes(key);
    }),
  );
  return printed.length === 1 ? printed[0]!.id : null;
}

/**
 * Splits a received total over the lines of one product: each line is filled up to what it still
 * needs, in invoice order, and anything beyond that goes to the last line, where it shows as excess.
 */
export function allocate(total: number, lines: { id: string; pending: number }[]): { id: string; qty: number }[] {
  const parts: { id: string; qty: number }[] = [];
  let left = roundQty(total);
  for (const line of lines) {
    if (left <= 0) break;
    const qty = roundQty(Math.min(left, Math.max(line.pending, 0)));
    if (qty > 0) parts.push({ id: line.id, qty });
    left = roundQty(left - qty);
  }
  if (left > 0 && lines.length > 0) {
    const last = lines[lines.length - 1]!.id;
    const existing = parts.find((p) => p.id === last);
    if (existing) existing.qty = roundQty(existing.qty + left);
    else parts.push({ id: last, qty: left });
  }
  return parts;
}
