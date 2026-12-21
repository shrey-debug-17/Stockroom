/** A piece of text on a PDF page, as PDF.js reports it. */
export interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

interface PdfRow {
  text: string;
  /** Baseline height from the bottom of the page. */
  y: number;
  /** The largest type on the line. */
  size: number;
}

function rowsFromPdfItems(items: unknown[]): PdfRow[] {
  const pieces = (items as Partial<PdfTextItem>[]).flatMap((item) => {
    if (typeof item.str !== "string" || !item.str.trim() || !item.transform) return [];
    const [, , c = 0, d = 0, x = 0, y = 0] = item.transform;
    const size = Math.max(Math.hypot(c, d), 1);
    return [{ text: item.str, x, y, width: item.width ?? 0, height: item.height || size || 8, size }];
  });
  pieces.sort((a, b) => b.y - a.y);
  const rows: (typeof pieces)[] = [];
  for (const piece of pieces) {
    const row = rows.at(-1);
    if (row && Math.abs(row[0]!.y - piece.y) <= Math.max(2, piece.height * 0.45)) row.push(piece);
    else rows.push([piece]);
  }
  return rows.map((row) => {
    row.sort((a, b) => a.x - b.x);
    let line = "";
    let end = -Infinity;
    for (const piece of row) {
      if (line && piece.x - end > piece.height * 0.15) line += " ";
      line += piece.text;
      end = piece.x + piece.width;
    }
    return { text: line, y: row[0]!.y, size: Math.max(...row.map((p) => p.size)) };
  });
}

/** Rebuilds the printed lines from a digital PDF's text, left to right and top to bottom. */
export function linesFromPdfItems(items: unknown[]): string {
  return rowsFromPdfItems(items)
    .map((r) => r.text)
    .join("\n");
}

/**
 * Lines in clearly larger type than the body, in the top half of the page, largest first. The
 * supplier's name is the heading, so the invoice reader looks here first.
 */
export function headingFromPdfItems(items: unknown[], pageHeight?: number): string {
  return headingLines(
    rowsFromPdfItems(items).map((r) => ({ text: r.text, size: r.size, top: r.y })),
    (r) => (pageHeight ? r.top >= pageHeight * 0.5 : true),
    (a, b) => b.top - a.top,
  );
}

/** The same for OCR lines, measured as fractions of the page from the top. */
export function headingFromOcrLines(lines: { text: string; top: number; bottom: number }[]): string {
  return headingLines(
    lines.filter((l) => l.text.trim()).map((l) => ({ text: l.text.trim(), size: l.bottom - l.top, top: l.top })),
    (l) => l.top <= 0.45,
    (a, b) => a.top - b.top,
  );
}

function headingLines<L extends { text: string; size: number }>(lines: L[], nearTop: (l: L) => boolean, higherFirst: (a: L, b: L) => number): string {
  if (lines.length < 3) return "";
  const sizes = lines.map((l) => l.size).sort((a, b) => a - b);
  const body = sizes[Math.floor(sizes.length / 2)]!;
  return lines
    .filter((l) => nearTop(l) && l.size >= body * 1.2 && /[A-Za-z]{3}/.test(l.text))
    .sort((a, b) => b.size - a.size || higherFirst(a, b))
    .slice(0, 6)
    .map((l) => l.text)
    .join("\n");
}

/** A page with fewer letters and digits than this is treated as a scan, not as digital text. */
export const MIN_PAGE_TEXT = 40;
export const hasText = (text: string) => text.replace(/[^A-Za-z0-9]/g, "").length >= MIN_PAGE_TEXT;
