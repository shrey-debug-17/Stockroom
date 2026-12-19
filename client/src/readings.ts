import { useSyncExternalStore } from "react";
import { api, fetchFile, messageOf, refreshAll } from "./api";
import { readInvoice, readLabel } from "./ocr/read";

/**
 * OCR jobs, kept outside the screens so a photo keeps being read while the receiver moves
 * on to the next one.
 */
export type Reading = { state: "running"; step: string; done: number } | { state: "failed"; message: string };

let jobs: ReadonlyMap<string, Reading> = new Map();
const tickets = new Map<string, number>();
const listeners = new Set<() => void>();

function put(id: string, reading: Reading | null): void {
  const next = new Map(jobs);
  if (reading) next.set(id, reading);
  else next.delete(id);
  jobs = next;
  listeners.forEach((l) => l());
}

export function useReading(id: string): Reading | undefined {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => jobs.get(id),
  );
}

async function run(id: string, work: (stillWanted: () => boolean) => Promise<void>): Promise<void> {
  if (jobs.get(id)?.state === "running") return;
  const ticket = (tickets.get(id) ?? 0) + 1;
  tickets.set(id, ticket);
  const stillWanted = () => tickets.get(id) === ticket;
  put(id, { state: "running", step: "Getting ready", done: 0 });
  try {
    await work(stillWanted);
    if (!stillWanted()) return;
    await refreshAll();
    put(id, null);
  } catch (error) {
    console.error("Reading failed", error);
    if (stillWanted()) put(id, { state: "failed", message: messageOf(error) });
  }
}

export function startInvoiceReading(invoiceId: string, fileId: string, options: { quarterTurns?: number; replace?: boolean } = {}): void {
  void run(
    invoiceId,
    async (stillWanted) => {
      const text = await readInvoice(await fetchFile(fileId), options.quarterTurns ?? 0, (step, done) => {
        if (stillWanted()) put(invoiceId, { state: "running", step, done });
      });
      if (stillWanted()) await api.invoices.applyReading.mutate({ id: invoiceId, text, replace: options.replace ?? false });
    },
  );
}

/**
 * Reads a box photo. Right after it is taken, the full-size photo still on the phone is read:
 * the uploaded copy is made smaller, and small print on a label reads worse from it.
 */
export function startLabelReading(photoId: string, fileId: string, quarterTurns = 0, original?: Blob): void {
  void run(
    photoId,
    async (stillWanted) => {
      const { text, barcode, boxesSeen } = await readLabel(original ?? (await fetchFile(fileId)), quarterTurns);
      if (stillWanted()) await api.receiving.applyReading.mutate({ photoId, text, barcode, boxesSeen });
    },
  );
}

/** Drops the OCR result and opens the empty form instead. */
export async function skipReading(kind: "invoice" | "label", id: string): Promise<void> {
  tickets.set(id, (tickets.get(id) ?? 0) + 1);
  if (kind === "invoice") await api.invoices.applyReading.mutate({ id, text: { full: "" }, replace: false });
  else await api.receiving.applyReading.mutate({ photoId: id, text: "", barcode: "" });
  await refreshAll();
  put(id, null);
}
