import type { InvoiceText } from "../../../shared/invoiceParser";
import { parseLabel } from "../../../shared/labelParser";
import { MODE, recognise, type OcrLine } from "./engine";
import { clean, crop, openImage, type Region } from "./image";
import { openPdf, pageText, renderPage } from "./pdf";

export type OnStep = (step: string, done: number) => void;

const WHOLE: Region = { left: 0, top: 0, right: 1, bottom: 1 };
const MAX_SCANNED_PAGES = 8;

/** Four passes over one page: everything, then the header, the order rows and the product codes. */
async function readInvoicePage(page: HTMLCanvasElement, withHeader: boolean, onStep: OnStep): Promise<Required<InvoiceText>> {
  onStep("Reading the whole page", 0.05);
  const full = await recognise(clean(crop(page, WHOLE, 2600)), MODE.auto);

  const table = tableRegion(full.lines);
  let header = "";
  if (withHeader) {
    onStep("Reading the header again, closer up", 0.4);
    header = (await recognise(clean(crop(page, { ...WHOLE, bottom: table.top + 0.02 }, 2600)), MODE.block)).text;
  }
  onStep("Reading the order rows", 0.65);
  const items = (await recognise(clean(crop(page, { ...WHOLE, ...table }, 2800)), MODE.block)).text;
  onStep("Checking product codes", 0.85);
  const codes = await recognise(
    clean(crop(page, { ...WHOLE, ...table, right: 0.65 }, 2800)),
    MODE.sparse,
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-/. ",
  );
  return { full: full.text, header, items, codes: codes.text };
}

/** Finds the order table from the first pass, or falls back to where it usually sits. */
function tableRegion(lines: OcrLine[]): { top: number; bottom: number } {
  const headings = /description|particulars|hsn|qty|quantity|rate|amount/gi;
  const start = lines.find((l) => new Set((l.text.match(headings) ?? []).map((w) => w.toLowerCase())).size >= 2);
  if (!start) return { top: 0.3, bottom: 0.85 };
  const end = lines.find((l) => l.top > start.bottom && /amount\s+chargeable|taxable|bank\s+details|declaration|grand\s+total/i.test(l.text));
  return { top: Math.max(start.top - 0.01, 0), bottom: Math.min(Math.max(end?.top ?? 0.9, start.bottom + 0.12), 1) };
}

export async function readInvoice(blob: Blob, quarterTurns: number, onStep: OnStep): Promise<InvoiceText> {
  if (blob.type !== "application/pdf") return readInvoicePage(await openImage(blob, quarterTurns), true, onStep);

  onStep("Opening the PDF", 0.02);
  const pdf = await openPdf(blob);
  try {
    const all: Required<InvoiceText> = { full: "", header: "", items: "", codes: "" };
    let scanned = 0;
    for (let n = 1; n <= pdf.numPages; n++) {
      const share = (step: string, done: number) => onStep(pdf.numPages > 1 ? `Page ${n} of ${pdf.numPages}: ${step}` : step, (n - 1 + done) / pdf.numPages);
      const page = await pdf.getPage(n);
      const text = await pageText(page);
      if (text.replace(/[^A-Za-z0-9]/g, "").length >= 40) {
        share("Reading the text", 0.5);
        all.full += `${text}\n`;
      } else if (scanned < MAX_SCANNED_PAGES) {
        scanned++;
        const read = await readInvoicePage(await renderPage(page, 2800), n === 1, share);
        all.full += `${read.full}\n`;
        all.header += read.header;
        all.items += `${read.items}\n`;
        all.codes += `${read.codes}\n`;
      }
      page.cleanup();
    }
    return all;
  } finally {
    await pdf.loadingTask.destroy();
  }
}

export async function readLabel(blob: Blob, quarterTurns: number): Promise<{ text: string; barcode: string }> {
  const image = await openImage(blob, quarterTurns);
  const barcode = await readBarcode(image);
  const prepared = clean(crop(image, WHOLE, 2200));
  let { text } = await recognise(prepared, MODE.auto);
  const found = parseLabel(text);
  if (!found.productCode || !found.printed) text += `\n${(await recognise(prepared, MODE.sparse)).text}`;
  return { text, barcode };
}

async function readBarcode(image: HTMLCanvasElement): Promise<string> {
  try {
    const { prepareZXingModule, readBarcodes } = await import("zxing-wasm/reader");
    prepareZXingModule({ overrides: { locateFile: (file: string) => `/ocr/${file}` } });
    const context = image.getContext("2d")!;
    const found = await readBarcodes(context.getImageData(0, 0, image.width, image.height), { tryHarder: true, maxNumberOfSymbols: 4 });
    return (found.find((b) => b.isValid && b.text.trim())?.text ?? "").trim().slice(0, 200);
  } catch (error) {
    // The label text is still worth reading without the barcode.
    console.error("Barcode reading failed", error);
    return "";
  }
}
