import { hasText, headingFromOcrLines } from "./pdfText";
import type { Procedures } from "../api-contract";
import { best, boxesSeen, countCodeMentions, countLabels, shapesHoldCodes, type Found, type Spot } from "./boxCount";
import { countItems } from "./counter";
import { focusMap, subjectArea } from "./focus";
import { findLabels, type LabelRect } from "./labelFinder";
import { parseLabel } from "../rules/labels";

/** What the phone read from an invoice, sent to the server to be read into fields. */
export type InvoiceText = Procedures["invoices.applyReading"]["input"]["text"];
import { MODE, recognise, type OcrLine } from "./engine";
import { clean, crop, openImage, straighten, turn, unrule, type Region } from "./image";
import type { Word } from "./locate";
import { openPdf, pageText, pageWords, renderPage } from "./pdf";

export type OnStep = (step: string, done: number) => void;

/** What the reader is looking at and what it has read so far, for the screen to show. */
export interface OnSee {
  page(number: number, picture: HTMLCanvasElement): void;
  area(region: Region): void;
  words(lines: Word[][]): void;
}

export const WHOLE: Region = { left: 0, top: 0, right: 1, bottom: 1 };
const MAX_SCANNED_PAGES = 8;

/** The words of one pass, placed on the whole page rather than on the part that was read. */
export function onPage(lines: OcrLine[], region: Region, page: number): Word[][] {
  const width = region.right - region.left;
  const height = region.bottom - region.top;
  return lines.map((l) =>
    l.words.map((w) => ({ text: w.text, page, x: region.left + w.left * width, y: region.top + w.top * height, w: (w.right - w.left) * width, h: (w.bottom - w.top) * height })),
  );
}

/** Four passes over one page: everything, then the header, the order rows and the product codes. */
async function readInvoicePage(page: HTMLCanvasElement, withHeader: boolean, onStep: OnStep, onSee?: OnSee, number = 1): Promise<Required<InvoiceText>> {
  onSee?.page(number, page);
  onSee?.area(WHOLE);
  onStep("Reading the whole page", 0.05);
  const full = await recognise(clean(crop(page, WHOLE, 2600)), MODE.auto);
  onSee?.words(onPage(full.lines, WHOLE, number));

  const table = tableRegion(full.lines);
  let header = "";
  if (withHeader) {
    onStep("Reading the header again, closer up", 0.4);
    const region = { ...WHOLE, bottom: table.top + 0.02 };
    onSee?.area(region);
    const read = await recognise(clean(crop(page, region, 2600)), MODE.block);
    header = read.text;
    onSee?.words(onPage(read.lines, region, number));
  }
  onStep("Reading the order rows", 0.65);
  onSee?.area({ ...WHOLE, ...table });
  const rows = await recognise(unrule(clean(crop(page, { ...WHOLE, ...table }, 2800))), MODE.block);
  const items = rows.text;
  onSee?.words(onPage(rows.lines, { ...WHOLE, ...table }, number));
  onStep("Checking product codes", 0.85);
  onSee?.area({ ...WHOLE, ...table, right: 0.65 });
  const codes = await recognise(
    unrule(clean(crop(page, { ...WHOLE, ...table, right: 0.65 }, 2800))),
    MODE.sparse,
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/. ",
  );
  onSee?.words(onPage(codes.lines, { ...WHOLE, ...table, right: 0.65 }, number));
  return { full: full.text, header, items, codes: codes.text, heading: headingFromOcrLines(full.lines) };
}

/** Finds the order table from the first pass, or falls back to where it usually sits. */
function tableRegion(lines: OcrLine[]): { top: number; bottom: number } {
  const headings = /description|particulars|hsn|qty|quantity|rate|amount/gi;
  const start = lines.find((l) => new Set((l.text.match(headings) ?? []).map((w) => w.toLowerCase())).size >= 2);
  if (!start) return { top: 0.3, bottom: 0.85 };
  const end = lines.find((l) => l.top > start.bottom && /amount\s+chargeable|taxable|bank\s+details|declaration|grand\s+total/i.test(l.text));
  return { top: Math.max(start.top - 0.01, 0), bottom: Math.min(Math.max(end?.top ?? 0.9, start.bottom + 0.12), 1) };
}

export async function readInvoice(blob: Blob, quarterTurns: number, onStep: OnStep, onSee?: OnSee): Promise<InvoiceText> {
  if (blob.type !== "application/pdf") return readInvoicePage(await openImage(blob, quarterTurns), true, onStep, onSee);

  onStep("Opening the PDF", 0.02);
  const pdf = await openPdf(blob);
  try {
    const all: Required<InvoiceText> = { full: "", header: "", items: "", codes: "", heading: "" };
    let scanned = 0;
    for (let n = 1; n <= pdf.numPages; n++) {
      const share = (step: string, done: number) => onStep(pdf.numPages > 1 ? `Page ${n} of ${pdf.numPages}: ${step}` : step, (n - 1 + done) / pdf.numPages);
      const page = await pdf.getPage(n);
      const { text, heading } = await pageText(page);
      if (hasText(text)) {
        share("Reading the text", 0.5);
        if (onSee) {
          onSee.page(n, await renderPage(page, 1400));
          onSee.words(await pageWords(page, n));
        }
        all.full += `${text}\n`;
        if (n === 1) all.heading = heading;
      } else if (scanned < MAX_SCANNED_PAGES) {
        scanned++;
        const read = await readInvoicePage(await renderPage(page, 2800), n === 1, share, onSee, n);
        all.full += `${read.full}\n`;
        all.header += read.header;
        all.items += `${read.items}\n`;
        all.codes += `${read.codes}\n`;
        if (n === 1) all.heading = read.heading;
      }
      page.cleanup();
    }
    return all;
  } finally {
    await pdf.loadingTask.destroy();
  }
}

export async function readLabel(blob: Blob, quarterTurns: number): Promise<{ text: string; barcode: string; boxesSeen: Found | null }> {
  const image = await openImage(blob, quarterTurns);
  const items = countItems(image); // on a thread of its own, while the text is read
  const small = crop(image, WHOLE, 900);
  const pixels = small.getContext("2d")!.getImageData(0, 0, small.width, small.height).data;
  const shapes = findLabels(pixels, small.width, small.height);
  // Only the product in focus is read. Cartons, papers and shelves blurred behind it are left out,
  // and the product is read at a higher resolution for it.
  const subject = subjectArea(focusMap(pixels, small.width, small.height));
  const area = productArea(subject, shapes);
  const codes = await readCodes(image, area);
  const prepared = clean(crop(image, area, 2200));
  // On a stack, a few labels read up close are far clearer than all of them read at once.
  const closeUp = await readLabelsCloseUp(image, shapes);
  const first = (await recognise(prepared, MODE.auto)).text;
  const found = parseLabel([closeUp, first].join("\n"));
  // The slower scattered-text pass is only worth it when nothing else read the label.
  const second = !closeUp && (!found.productCode || !found.printed) ? (await recognise(prepared, MODE.sparse)).text : "";
  const text = [closeUp, first, second].filter(Boolean).join("\n");
  // Each whole-photo pass reads every label once, so the passes are compared rather than added up.
  const code = parseLabel(text).productCode;
  // On a close-up of one product, the code is printed on more than one sticker (the maker's label
  // and the importer's), so the times it was read say nothing about how many there are.
  const closeUpOfOne = subject !== null && shapes.length < 2;
  const mentions = closeUpOfOne ? 0 : Math.max(countCodeMentions(first, code), countCodeMentions(second, code));
  // On a close-up of one bag or box, the patches found are other things and the code is printed
  // on more than one sticker, so the codes read are the count.
  const coded = countLabels(codes.spots);
  const rules = shapesHoldCodes(shapes, codes.spots, image.width, image.height) ? boxesSeen(shapes, coded, mentions, quarterTurns) : boxesSeen([], coded, 0, quarterTurns);
  return { text, barcode: codes.barcode, boxesSeen: best(await items, coded, rules, closeUpOfOne, quarterTurns) };
}

/** The area in focus, widened to take in every label found, or the whole photo. */
export function productArea(subject: Region | null, shapes: LabelRect[]): Region {
  if (!subject) return WHOLE;
  const area = { ...subject };
  for (const r of shapes) {
    area.left = Math.min(area.left, r.x);
    area.top = Math.min(area.top, r.y);
    area.right = Math.max(area.right, r.x + r.w);
    area.bottom = Math.max(area.bottom, r.y + r.h);
  }
  return area;
}

/**
 * Reads the three largest labels one at a time. Labels on one stack usually face alike, so the way
 * that worked for the last label is tried first.
 */
async function readLabelsCloseUp(image: HTMLCanvasElement, shapes: LabelRect[]): Promise<string> {
  if (shapes.length < 2) return "";
  const largest = [...shapes].sort((a, b) => b.w * b.h - a.w * a.h).slice(0, 3);
  const texts: string[] = [];
  let order = TURNS;
  for (const r of largest) {
    const read = await readCloseUp(image, r, order);
    order = [read.turns, ...TURNS.filter((t) => t !== read.turns)];
    texts.push(read.text);
  }
  return texts.join("\n");
}

/** Quarter turns in the order they are tried: labels on a stack can face any way. */
export const TURNS = [0, 1, 3, 2];

/** One label, straightened by its measured angle and then turned until its text reads best. */
export async function readCloseUp(image: HTMLCanvasElement, r: LabelRect, order: number[], size = 1400): Promise<{ text: string; confidence: number; turns: number }> {
  const pad = 0.12;
  const region = {
    left: Math.max(0, r.x - r.w * pad),
    top: Math.max(0, r.y - r.h * pad),
    right: Math.min(1, r.x + r.w * (1 + pad)),
    bottom: Math.min(1, r.y + r.h * (1 + pad)),
  };
  // The finder measured the turn in screen coordinates, where y points down, so undo it.
  const label = clean(straighten(crop(image, region, size), -(r.angle ?? 0)));
  let best = { text: "", confidence: -1, turns: 0 };
  for (const quarterTurns of order) {
    const read = await recognise(turn(label, quarterTurns), MODE.block);
    if (read.confidence > best.confidence) best = { ...read, turns: quarterTurns };
    if (read.confidence >= 60) break;
  }
  return best;
}

/** A code that was read: what it holds, and the way it faces on the photo, in degrees clockwise. */
export type CodeSpot = Spot & { text: string; angle: number };

/** Overlapping quarters of a photo. */
export const QUARTERS: Region[] = [0, 0.4].flatMap((top) => [0, 0.4].map((left) => ({ left, top, right: left + 0.6, bottom: top + 0.6 })));

/**
 * Reads the barcodes and QR codes in parts of a photo, placed on the whole of it. Without the
 * reader (it couldn't be loaded) there are none, and the text is still worth reading.
 */
export async function codeReader(image: HTMLCanvasElement): Promise<(region: Region, zoom: number, cleaned?: boolean) => Promise<CodeSpot[]>> {
  const { prepareZXingModule, readBarcodes } = await import("zxing-wasm/reader");
  prepareZXingModule({ overrides: { locateFile: (file: string) => `/ocr/${file}` } });
  return async (region, zoom, cleaned = false) => {
    const w = (region.right - region.left) * image.width;
    const h = (region.bottom - region.top) * image.height;
    // Closer up than this, a code is only slower to read.
    const part = crop(image, region, zoom > 1 ? Math.min(Math.max(w, h) * zoom, 1600) : Math.max(w, h));
    const view = cleaned ? clean(part) : part;
    const scale = view.width / w;
    const found = await readBarcodes(view.getContext("2d")!.getImageData(0, 0, view.width, view.height), {
      tryHarder: true,
      maxNumberOfSymbols: 60,
    });
    return found
      .filter((code) => code.isValid)
      .map((code) => {
        const p = code.position;
        const corners = [p.topLeft, p.topRight, p.bottomRight, p.bottomLeft];
        return {
          text: code.text.trim(),
          format: code.format,
          x: region.left * image.width + corners.reduce((t, c) => t + c.x, 0) / 4 / scale,
          y: region.top * image.height + corners.reduce((t, c) => t + c.y, 0) / 4 / scale,
          angle: (Math.atan2(p.topRight.y - p.topLeft.y, p.topRight.x - p.topLeft.x) * 180) / Math.PI,
          size: Math.hypot(p.topLeft.x - p.bottomRight.x, p.topLeft.y - p.bottomRight.y) / 1.41 / scale,
        };
      });
  };
}

/** Whether a code lies in the part of the photo that is in focus. A code on something behind the product is not the product's. */
export const inArea = (s: Spot, area: Region, image: HTMLCanvasElement) =>
  s.x >= area.left * image.width && s.x <= area.right * image.width && s.y >= area.top * image.height && s.y <= area.bottom * image.height;

/**
 * Reads every barcode and QR code in the photo. Small codes on a stack of boxes are easier to
 * find in closer, overlapping quarters, so those are read too and merged by position.
 */
export async function readCodes(image: HTMLCanvasElement, area: Region): Promise<{ barcode: string; spots: CodeSpot[] }> {
  try {
    const look = await codeReader(image);
    const spots: CodeSpot[] = [];
    const read = async (region: Region, zoom: number) => {
      spots.push(...(await look(region, zoom)).filter((s) => inArea(s, area, image)));
    };
    await read(WHOLE, 1);
    for (const quarter of QUARTERS) await read(quarter, 1);
    if (countLabels(spots) < 2) for (const quarter of QUARTERS) await read(quarter, 2);
    return { barcode: spots.find((s) => s.text)?.text.slice(0, 200) ?? "", spots };
  } catch (error) {
    // The label text is still worth reading without the codes.
    console.error("Barcode reading failed", error);
    return { barcode: "", spots: [] };
  }
}
