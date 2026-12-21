import { roundQty } from "./quantity";

/**
 * What the phone shows while a receiver types: whether a code matches an invoice line, and the
 * invoice lines grouped by product. The server decides with the same rules in Python
 * (backend/rules/reconcile.py); tests/unit/sameAsServer.test.ts keeps the two the same.
 */

export interface Balance {
  ordered: number;
  received: number;
  pending: number;
  excess: number;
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
