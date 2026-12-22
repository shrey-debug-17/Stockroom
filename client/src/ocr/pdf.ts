import { linesOf, type Word } from "./locate";
import { headingFromPdfItems, linesFromPdfItems, type PdfTextItem } from "./pdfText";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

export async function openPdf(blob: Blob): Promise<PDFDocumentProxy> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  return pdfjs.getDocument({
    data: new Uint8Array(await blob.arrayBuffer()),
    cMapUrl: "/pdfjs/cmaps/",
    standardFontDataUrl: "/pdfjs/standard_fonts/",
    wasmUrl: "/pdfjs/wasm/",
    iccUrl: "/pdfjs/iccs/",
  }).promise;
}

export async function renderPage(page: PDFPageProxy, longSide: number): Promise<HTMLCanvasElement> {
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: longSide / Math.max(base.width, base.height) });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await page.render({ canvas, viewport }).promise;
  return canvas;
}

/** The words of a digital PDF page and where each is printed, line by line. */
export async function pageWords(page: PDFPageProxy, number: number): Promise<Word[][]> {
  const { items } = await page.getTextContent();
  const view = page.getViewport({ scale: 1 });
  // From the PDF's own coordinates (from the bottom, possibly turned) to the page as shown.
  const [a, b, c2, d2, e, f] = view.transform as [number, number, number, number, number, number];
  const shown = (px: number, py: number): [number, number] => [a * px + c2 * py + e, b * px + d2 * py + f];
  const words: Word[] = [];
  for (const item of items as Partial<PdfTextItem>[]) {
    if (!item.str?.trim() || !item.transform) continue;
    const [, , c = 0, d = 0, x = 0, y = 0] = item.transform;
    const size = Math.hypot(c, d) || item.height || 8;
    const [x0, y0] = shown(x, y - size * 0.2);
    const [x1, y1] = shown(x + (item.width ?? 0), y + size * 0.85);
    const left = Math.min(x0, x1);
    const width = Math.abs(x1 - x0);
    // PDF.js gives runs of text; each word's place in the run is worked out from its letters.
    for (const m of item.str.matchAll(/\S+/g)) {
      const from = m.index / item.str.length;
      words.push({ text: m[0], page: number, x: (left + from * width) / view.width, y: Math.min(y0, y1) / view.height, w: ((m[0].length / item.str.length) * width) / view.width, h: Math.abs(y1 - y0) / view.height });
    }
  }
  return linesOf(words);
}

/** Rebuilds the printed lines from a digital PDF's text, left to right and top to bottom. */
export async function pageText(page: PDFPageProxy): Promise<{ text: string; heading: string }> {
  const { items } = await page.getTextContent();
  return { text: linesFromPdfItems(items), heading: headingFromPdfItems(items, page.view[3]) };
}
