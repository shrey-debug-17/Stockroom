import { useSyncExternalStore } from "react";
import { api, fetchFile, messageOf, refreshAll, type Invoice } from "./api";
import type { Region } from "./ocr/image";
import { locate, printedArea, type Finding, type Rect, type Word } from "./ocr/locate";
import { openPdf, pageWords } from "./ocr/pdf";
import { readGoods, type Wanted } from "./ocr/products";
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
    if (!stillWanted()) return;
    show(id, null);
    put(id, { state: "failed", message: messageOf(error) });
  }
}

/** What an invoice reading looked at and found, for the screen to show. Kept only while the app is open. */
export interface Scan {
  /** reading: OCR is running. reveal: the values are being lifted out. done: only the places are kept. */
  phase: "reading" | "reveal" | "done";
  turns: number;
  startedAt: number;
  pages: { number: number; url: string; width: number; height: number }[];
  /** The part being read now. */
  area: { page: number; region: Region } | null;
  lines: Word[][];
  /** Where in `lines` the latest pass starts. */
  fresh: number;
  findings: Finding[];
  /** The printed part of the first page, without the table or hand around the paper. */
  frame: Rect | null;
}

/**
 * Invoice photos as they were taken, kept until they are first read. The stored copy is made
 * smaller, and this way the reading doesn't lose anything by it. A few at most: they are large.
 */
const originals = new Map<string, Blob>();
export function keepOriginal(fileId: string, photo: Blob): void {
  originals.set(fileId, photo);
  for (const old of [...originals.keys()].slice(0, -4)) originals.delete(old);
}

let scans: ReadonlyMap<string, Scan> = new Map();

function show(id: string, change: Partial<Scan> | null): void {
  const next = new Map(scans);
  const before = next.get(id);
  if (change && before) next.set(id, { ...before, ...change });
  else if (change) next.set(id, { phase: "reading", turns: 0, startedAt: performance.now(), pages: [], area: null, lines: [], fresh: 0, findings: [], frame: null, ...change });
  else next.delete(id);
  // The pictures are only for the animation, and are let go once it is over.
  for (const page of before?.pages ?? []) if (!next.get(id)?.pages.includes(page)) URL.revokeObjectURL(page.url);
  scans = next;
  listeners.forEach((l) => l());
}

export function useScan(id: string): Scan | undefined {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => scans.get(id),
  );
}

/** The animation is over, or was skipped: the form takes its place and keeps the boxes. */
export function finishScan(id: string): void {
  if (scans.has(id)) show(id, { phase: "done", pages: [], area: null, lines: [] });
}

/** Boxes from a live scan, which read the invoice before it was saved. */
export function keepBoxes(id: string, findings: Finding[], frame: Rect | null): void {
  show(id, { phase: "done", findings, frame });
}

const placing = new Set<string>();
/** Finds the values on a digital PDF that wasn't read here, such as one that arrived by email. No OCR is needed. */
export async function placeOnPdf(invoice: Invoice): Promise<void> {
  if (!invoice.file || scans.has(invoice.id) || placing.has(invoice.id)) return;
  placing.add(invoice.id);
  try {
    const pdf = await openPdf(await fetchFile(invoice.file.id));
    try {
      const lines: Word[][] = [];
      for (let n = 1; n <= Math.min(pdf.numPages, 20); n++) lines.push(...(await pageWords(await pdf.getPage(n), n)));
      if (!scans.has(invoice.id)) show(invoice.id, { phase: "done", findings: locate(lines, invoice) });
    } finally {
      await pdf.loadingTask.destroy();
    }
  } catch (error) {
    console.error("Placing the values on the PDF failed", error); // the form works without the boxes
  } finally {
    placing.delete(invoice.id);
  }
}

async function addPage(id: string, stillWanted: () => boolean, number: number, picture: HTMLCanvasElement): Promise<void> {
  const scale = Math.min(1, 1600 / Math.max(picture.width, picture.height));
  const small = document.createElement("canvas");
  small.width = Math.round(picture.width * scale);
  small.height = Math.round(picture.height * scale);
  small.getContext("2d")?.drawImage(picture, 0, 0, small.width, small.height);
  const blob = await new Promise<Blob | null>((done) => small.toBlob(done, "image/jpeg", 0.85));
  const scan = scans.get(id);
  if (!blob || !scan || !stillWanted() || scan.phase !== "reading") return;
  show(id, { pages: [...scan.pages, { number, url: URL.createObjectURL(blob), width: small.width, height: small.height }] });
}

export function startInvoiceReading(invoiceId: string, fileId: string, options: { quarterTurns?: number; replace?: boolean } = {}): void {
  void run(
    invoiceId,
    async (stillWanted) => {
      show(invoiceId, null);
      show(invoiceId, { turns: options.quarterTurns ?? 0 });
      let page = 1;
      const pictures: Promise<void>[] = [];
      const text = await readInvoice(
        originals.get(fileId) ?? (await fetchFile(fileId)),
        options.quarterTurns ?? 0,
        (step, done) => {
          if (stillWanted()) put(invoiceId, { state: "running", step, done });
        },
        {
          page: (number, picture) => {
            page = number;
            pictures.push(addPage(invoiceId, stillWanted, number, picture).catch(() => undefined));
          },
          area: (region) => stillWanted() && show(invoiceId, { area: { page, region } }),
          words: (lines) => {
            const before = scans.get(invoiceId)?.lines ?? [];
            const all = [...before, ...lines];
            if (stillWanted()) show(invoiceId, { lines: all, fresh: before.length, frame: printedArea(all) });
          },
        },
      );
      if (!stillWanted()) return;
      await api.invoices.applyReading.mutate({ id: invoiceId, text, replace: options.replace ?? false });
      originals.delete(fileId);
      // Showing where each value came from is extra: if it fails, the reading still stands.
      try {
        await Promise.all(pictures);
        const read = await api.invoices.get.query({ id: invoiceId });
        const scan = scans.get(invoiceId);
        const findings = scan ? locate(scan.lines, read) : [];
        if (stillWanted() && scan) show(invoiceId, { phase: findings.length > 0 && scan.pages.length > 0 ? "reveal" : "done", findings, area: null });
      } catch (error) {
        console.error("Placing the values on the document failed", error);
        if (stillWanted()) show(invoiceId, null);
      }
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

/** Reads a scanned bill, one without text of its own. */
export function startBillReading(billId: string, fileId: string): void {
  void run(billId, async (stillWanted) => {
    const text = await readInvoice(await fetchFile(fileId), 0, (step, done) => {
      if (stillWanted()) put(billId, { state: "running", step, done });
    });
    if (stillWanted()) await api.bills.applyReading.mutate({ id: billId, text });
  });
}

/** Reads a photo of goods going out on a bill. `wanted` are the products still to send. */
export function startGoodsReading(billId: string, photoId: string, fileId: string, wanted: Wanted[], original?: Blob): void {
  void run(photoId, async (stillWanted) => {
    let step = 0;
    const read = await readGoods(original ?? (await fetchFile(fileId)), wanted, (text) => {
      step++;
      if (stillWanted()) put(photoId, { state: "running", step: text, done: 1 - 0.8 ** step });
    });
    if (stillWanted()) await api.bills.readPhoto.mutate({ id: billId, photoId, ...read });
  });
}

/** Stops reading a photo of goods: a person enters what is on it. */
export function stopGoodsReading(photoId: string): void {
  tickets.set(photoId, (tickets.get(photoId) ?? 0) + 1);
  put(photoId, null);
}

/** Drops the OCR result and opens the empty form instead. */
export async function skipReading(kind: "invoice" | "label" | "bill", id: string): Promise<void> {
  tickets.set(id, (tickets.get(id) ?? 0) + 1);
  show(id, null);
  if (kind === "invoice") await api.invoices.applyReading.mutate({ id, text: { full: "" }, replace: false });
  else if (kind === "bill") await api.bills.applyReading.mutate({ id, text: { full: "" } });
  else await api.receiving.applyReading.mutate({ photoId: id, text: "", barcode: "" });
  await refreshAll();
  put(id, null);
}
