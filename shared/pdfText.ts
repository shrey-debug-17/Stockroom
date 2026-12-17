/** A piece of text on a PDF page, as PDF.js reports it. */
export interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

/** Rebuilds the printed lines from a digital PDF's text, left to right and top to bottom. */
export function linesFromPdfItems(items: unknown[]): string {
  const pieces = (items as Partial<PdfTextItem>[]).flatMap((item) => {
    if (typeof item.str !== "string" || !item.str.trim() || !item.transform) return [];
    return [{ text: item.str, x: item.transform[4]!, y: item.transform[5]!, width: item.width ?? 0, height: item.height || 8 }];
  });
  pieces.sort((a, b) => b.y - a.y);
  const rows: (typeof pieces)[] = [];
  for (const piece of pieces) {
    const row = rows.at(-1);
    if (row && Math.abs(row[0]!.y - piece.y) <= Math.max(2, piece.height * 0.45)) row.push(piece);
    else rows.push([piece]);
  }
  return rows
    .map((row) => {
      row.sort((a, b) => a.x - b.x);
      let line = "";
      let end = -Infinity;
      for (const piece of row) {
        if (line && piece.x - end > piece.height * 0.15) line += " ";
        line += piece.text;
        end = piece.x + piece.width;
      }
      return line;
    })
    .join("\n");
}

/** A page with fewer letters and digits than this is treated as a scan, not as digital text. */
export const MIN_PAGE_TEXT = 40;
export const hasText = (text: string) => text.replace(/[^A-Za-z0-9]/g, "").length >= MIN_PAGE_TEXT;
