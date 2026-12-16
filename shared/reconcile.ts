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
}

/** Only confirmed receipts count, and only against the exact line they were linked to. */
export function reconcile<L extends { id: string; orderedQty: number | null }>(
  lines: L[],
  receipts: CountedReceipt[],
): Map<string, Balance> {
  const received = new Map<string, number>();
  for (const r of receipts) {
    if (r.status !== "confirmed" || !r.invoiceLineId) continue;
    received.set(r.invoiceLineId, (received.get(r.invoiceLineId) ?? 0) + r.total);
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

export type CodeMatch = "exact" | "similar" | "different" | "unknown";

export function compareCodes(a: string, b: string): CodeMatch {
  const strict = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!strict(a) || !strict(b)) return "unknown";
  if (strict(a) === strict(b)) return "exact";
  return looseCode(a) === looseCode(b) ? "similar" : "different";
}
