import ExcelJS from "exceljs";
import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib";
import sharp from "sharp";
import { formatDay } from "../../shared/dates";
import type { Actor } from "../common";
import type { Collections } from "../db";
import type { FileStore } from "./files";
import { readFileFor } from "./files";
import { products, type InvoiceReport, type ReportReceipt } from "./reports";
import { listInvoices } from "./invoices";

/**
 * Downloadable reports. Photos are shrunk before they go in, so a report with dozens of them
 * stays small enough to email and the server stays within a small host's memory.
 */

const MAX_PHOTOS = 80;

async function shrink(bytes: Buffer, longSide: number): Promise<Buffer> {
  return sharp(bytes, { failOn: "none" })
    .rotate()
    .resize({ width: longSide, height: longSide, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 72, mozjpeg: true })
    .toBuffer();
}

async function fileBytes(db: Collections, store: FileStore, actor: Actor, id: { toHexString(): string } | null) {
  if (!id) return null;
  try {
    return await readFileFor(db, store, actor, id.toHexString());
  } catch {
    return null; // A missing file leaves a gap in the report rather than failing it.
  }
}

const when = (d: Date) =>
  d.toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
const qty = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 3 });
/** "Line 3", or for a receipt split over a product's lines, "L1: 2, L2: 4". */
const splitText = (r: ReportReceipt) => (r.split.length > 1 ? r.split.map((s) => `L${s.line}: ${qty(s.qty)}`).join(", ") : `Line ${r.split[0]?.line ?? "-"}`);

/** Safe, readable file names: "Stockroom AUTO-26-27-3316.pdf". */
export function reportName(invoiceNumber: string, extension: string): string {
  const base = invoiceNumber.replace(/[^A-Za-z0-9 ._-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "invoice";
  return `Stockroom ${base}.${extension}`;
}

/* -------------------------------------------------------------------- PDF */

const INK = rgb(0.086, 0.125, 0.18);
const SOFT = rgb(0.32, 0.376, 0.478);
const LINE = rgb(0.79, 0.82, 0.87);
const TRACK = rgb(0.875, 0.898, 0.933);
const GREEN = rgb(0.09, 0.447, 0.29);
const RED = rgb(0.722, 0.188, 0.11);
const BLUE = rgb(0.102, 0.31, 0.639);

/** The standard PDF fonts only cover Western European characters. */
function plain(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/₹/g, "Rs ")
    .replace(/[^\x20-\x7e\xa0-\xff]/g, "?");
}

class Writer {
  page!: PDFPage;
  y = 0;
  readonly margin = 42;
  readonly width = 595.28;
  readonly height = 841.89;
  constructor(readonly doc: PDFDocument, readonly font: PDFFont, readonly bold: PDFFont) {
    this.newPage();
  }
  get inner() {
    return this.width - this.margin * 2;
  }
  newPage() {
    this.page = this.doc.addPage([this.width, this.height]);
    this.y = this.height - this.margin;
  }
  room(needed: number) {
    if (this.y - needed < this.margin) this.newPage();
  }
  text(value: string, x: number, size: number, options: { bold?: boolean; color?: ReturnType<typeof rgb>; maxWidth?: number } = {}) {
    const font = options.bold ? this.bold : this.font;
    let t = plain(value);
    if (options.maxWidth) while (t.length > 1 && font.widthOfTextAtSize(t, size) > options.maxWidth) t = `${t.slice(0, -2)}…`.replace(/…+$/, "…");
    this.page.drawText(t.replace("…", "..."), { x, y: this.y, size, font, color: options.color ?? INK });
  }
  /** Wrapped paragraph; returns the height used. */
  paragraph(value: string, size: number, color = INK) {
    const words = plain(value).split(/\s+/);
    let line = "";
    const lines: string[] = [];
    for (const word of words) {
      const next = line ? `${line} ${word}` : word;
      if (this.font.widthOfTextAtSize(next, size) > this.inner && line) {
        lines.push(line);
        line = word;
      } else line = next;
    }
    if (line) lines.push(line);
    for (const l of lines) {
      this.room(size * 1.5);
      this.page.drawText(l, { x: this.margin, y: this.y, size, font: this.font, color });
      this.y -= size * 1.45;
    }
  }
  heading(value: string) {
    this.room(46);
    this.y -= 10;
    this.text(value, this.margin, 15, { bold: true });
    this.y -= 8;
    this.page.drawRectangle({ x: this.margin, y: this.y, width: this.inner, height: 1.5, color: INK });
    this.y -= 18;
  }
  /** A table with fixed columns; long cells are cut to fit. */
  table(columns: { title: string; width: number; align?: "right" }[], rows: string[][], size = 8.5) {
    const xs: number[] = [];
    let x = this.margin;
    for (const c of columns) {
      xs.push(x);
      x += c.width * this.inner;
    }
    const drawHeader = () => {
      columns.forEach((c, i) => this.cell(c.title, xs[i]!, c.width * this.inner, c.align, size, true));
      this.y -= 4;
      this.page.drawRectangle({ x: this.margin, y: this.y, width: this.inner, height: 0.75, color: LINE });
      this.y -= size + 6;
    };
    this.room(size * 4);
    drawHeader();
    for (const row of rows) {
      if (this.y - size * 2 < this.margin) {
        this.newPage();
        drawHeader();
      }
      row.forEach((value, i) => this.cell(value, xs[i]!, columns[i]!.width * this.inner, columns[i]!.align, size, false));
      this.y -= size + 7;
    }
    this.y -= 6;
  }
  private cell(value: string, x: number, width: number, align: "right" | undefined, size: number, bold: boolean) {
    const font = bold ? this.bold : this.font;
    let t = plain(value);
    while (t.length > 1 && font.widthOfTextAtSize(t, size) > width - 6) t = t.slice(0, -1);
    const w = font.widthOfTextAtSize(t, size);
    this.page.drawText(t, { x: align === "right" ? x + width - 6 - w : x, y: this.y, size, font, color: bold ? SOFT : INK });
  }
}

/**
 * Ordered against received for each product, drawn like the app: a grey track to what was
 * ordered, green for what arrived within it, and red hatching past the end for excess.
 */
function drawChart(w: Writer, items: InvoiceReport["products"]) {
  const labelWidth = 150;
  const numbersWidth = 120;
  const barWidth = w.inner - labelWidth - numbersWidth;
  const span = Math.max(1, ...items.map((p) => Math.max(p.balance.ordered, p.balance.received)));
  // Legend
  w.room(30);
  const legend: [string, ReturnType<typeof rgb>][] = [["Ordered", TRACK], ["Received", GREEN], ["Excess", RED]];
  let lx = w.margin;
  for (const [name, color] of legend) {
    w.page.drawRectangle({ x: lx, y: w.y - 1, width: 10, height: 8, color });
    w.page.drawText(name, { x: lx + 14, y: w.y, size: 8.5, font: w.font, color: SOFT });
    lx += 24 + w.font.widthOfTextAtSize(name, 8.5) + 12;
  }
  w.y -= 20;
  for (const p of items) {
    w.room(26);
    const name = p.productCode || p.description || "Unnamed product";
    w.text(name, w.margin, 9, { bold: true, maxWidth: labelWidth - 8 });
    const x0 = w.margin + labelWidth;
    const top = w.y - 3;
    const ordered = (p.balance.ordered / span) * barWidth;
    const within = (Math.min(p.balance.received, p.balance.ordered) / span) * barWidth;
    const excess = (p.balance.excess / span) * barWidth;
    w.page.drawRectangle({ x: x0, y: top, width: Math.max(ordered, 1), height: 11, color: TRACK });
    if (within > 0) w.page.drawRectangle({ x: x0, y: top, width: within, height: 11, color: GREEN });
    if (excess > 0) {
      const ex = x0 + ordered + 1.5;
      w.page.drawRectangle({ x: ex, y: top, width: excess, height: 11, color: RED });
      for (let hx = ex + 3; hx < ex + excess; hx += 5) w.page.drawLine({ start: { x: hx, y: top }, end: { x: Math.min(hx + 4, ex + excess), y: top + 11 }, thickness: 1, color: rgb(1, 1, 1), opacity: 0.45 });
    }
    w.page.drawRectangle({ x: x0 + ordered - 1, y: top - 2, width: 2, height: 15, color: INK });
    const summary = `${qty(p.balance.received)} of ${qty(p.balance.ordered)}${p.balance.excess > 0 ? `, ${qty(p.balance.excess)} over` : p.balance.pending > 0 ? `, ${qty(p.balance.pending)} to come` : ""}`;
    w.text(summary, x0 + barWidth + 10, 8.5, { color: SOFT, maxWidth: numbersWidth - 10 });
    w.y -= 22;
  }
  w.y -= 4;
}

async function embed(doc: PDFDocument, bytes: Buffer, longSide: number): Promise<PDFImage | null> {
  try {
    return await doc.embedJpg(await shrink(bytes, longSide));
  } catch {
    return null;
  }
}

export async function invoicePdf(db: Collections, store: FileStore, actor: Actor, report: InvoiceReport): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle(plain(`Receiving report ${report.invoice.invoiceNumber}`));
  doc.setCreator("Stockroom");
  const w = new Writer(doc, await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold));
  const { invoice, lines, receipts } = report;
  const total = (k: "ordered" | "received" | "pending" | "excess") => lines.reduce((t, l) => t + l.balance[k], 0);

  // Title block
  w.page.drawRectangle({ x: 0, y: w.height - 8, width: w.width, height: 8, color: BLUE });
  w.text("Receiving report", w.margin, 11, { color: SOFT });
  w.y -= 26;
  w.text(invoice.invoiceNumber || "Invoice without a number", w.margin, 22, { bold: true, maxWidth: w.inner });
  w.y -= 18;
  w.text(invoice.supplier, w.margin, 11, { maxWidth: w.inner });
  w.y -= 15;
  const status = invoice.status === "confirmed" ? "Confirmed" : "Not confirmed yet, so nothing counts against it";
  w.text(`Invoice date ${formatDay(invoice.invoiceDate) || "not set"}   ·   ${status}`.replace("·", "-"), w.margin, 9, { color: SOFT });
  w.y -= 13;
  w.text(`Made ${when(new Date())} by ${actor.name}`, w.margin, 9, { color: SOFT });
  w.y -= 26;

  // Headline figures
  const figures: [string, number, ReturnType<typeof rgb>][] = [["Ordered", total("ordered"), INK], ["Received", total("received"), GREEN], ["Pending", total("pending"), INK], ["Excess", total("excess"), total("excess") > 0 ? RED : INK]];
  figures.forEach(([name, value, color], i) => {
    const x = w.margin + (i * w.inner) / 4;
    w.page.drawText(name, { x, y: w.y + 14, size: 9, font: w.font, color: SOFT });
    w.page.drawText(qty(value), { x, y: w.y - 8, size: 20, font: w.bold, color });
  });
  w.y -= 24;
  w.text("All quantities are in units.", w.margin, 8.5, { color: SOFT });
  w.y -= 10;

  w.heading("Ordered against received");
  drawChart(w, report.products);

  w.heading("Invoice lines");
  w.table(
    [
      { title: "#", width: 0.05 },
      { title: "Product code", width: 0.2 },
      { title: "Description", width: 0.35 },
      { title: "Ordered", width: 0.1, align: "right" },
      { title: "Received", width: 0.1, align: "right" },
      { title: "Pending", width: 0.1, align: "right" },
      { title: "Excess", width: 0.1, align: "right" },
    ],
    lines.map((l) => [String(l.number), l.productCode, l.description, qty(l.balance.ordered), qty(l.balance.received), qty(l.balance.pending), qty(l.balance.excess)]),
  );

  w.heading("Receipts");
  if (receipts.length === 0) w.paragraph("Nothing has been received against this invoice yet.", 10, SOFT);
  else {
    w.table(
      [
        { title: "When", width: 0.18 },
        { title: "By", width: 0.14 },
        { title: "Product", width: 0.15 },
        { title: "Count", width: 0.2 },
        { title: "Lines (units)", width: 0.17 },
        { title: "Status", width: 0.16 },
      ],
      receipts.map((r) => [
        when(r.confirmedAt),
        r.confirmedBy,
        r.productCode || r.productName,
        `${qty(r.boxes)} ${r.packing === "bags" ? "bag" : "box"} x ${qty(r.unitsPerBox)} = ${qty(r.total)}`,
        splitText(r),
        r.voided ? `Undone: ${r.voided.reason}` : "Counted",
      ]),
    );
  }

  // The invoice itself: an image goes in as a picture, a PDF's own pages are copied in whole.
  const original = await fileBytes(db, store, actor, invoice.fileId);
  if (original?.mime === "application/pdf") {
    try {
      const source = await PDFDocument.load(original.bytes, { ignoreEncryption: true });
      const pages = await doc.copyPages(source, source.getPageIndices().slice(0, 20));
      pages.forEach((p) => doc.addPage(p));
    } catch {
      w.heading("Invoice document");
      w.paragraph("The uploaded invoice PDF couldn't be added to this report. Open it in Stockroom instead.", 10, SOFT);
    }
  } else if (original) {
    const image = await embed(doc, original.bytes, 1600);
    if (image) {
      w.newPage();
      w.heading("Invoice document");
      const scale = Math.min(w.inner / image.width, (w.y - w.margin) / image.height);
      w.page.drawImage(image, { x: w.margin, y: w.y - image.height * scale, width: image.width * scale, height: image.height * scale });
    }
  }

  // Product photos, two to a row, each captioned with what was counted from it.
  const withPhotos = receipts.filter((r) => r.fileId).slice(0, MAX_PHOTOS);
  if (withPhotos.length > 0) {
    w.newPage();
    w.heading("Product photos");
    const gap = 16;
    const cellW = (w.inner - gap) / 2;
    const cellH = 250;
    let column = 0;
    for (const r of withPhotos) {
      const file = await fileBytes(db, store, actor, r.fileId);
      const image = file && (await embed(doc, file.bytes, 900));
      if (!image) continue;
      if (column === 0) w.room(cellH + 40);
      const x = w.margin + column * (cellW + gap);
      const scale = Math.min(cellW / image.width, cellH / image.height);
      w.page.drawImage(image, { x, y: w.y - cellH + (cellH - image.height * scale), width: image.width * scale, height: image.height * scale });
      const caption = `${r.productCode || r.productName || "Item"}: ${qty(r.total)} units${r.voided ? " (undone)" : ""}`;
      w.page.drawText(plain(caption).slice(0, 60), { x, y: w.y - cellH - 13, size: 8.5, font: w.bold, color: INK });
      w.page.drawText(plain(`${r.confirmedBy}, ${when(r.confirmedAt)}`).slice(0, 70), { x, y: w.y - cellH - 25, size: 8, font: w.font, color: SOFT });
      column = (column + 1) % 2;
      if (column === 0) w.y -= cellH + 40;
    }
    if (receipts.filter((r) => r.fileId).length > MAX_PHOTOS) {
      if (column !== 0) w.y -= cellH + 40;
      w.paragraph(`Only the first ${MAX_PHOTOS} photos are included. The rest are in Stockroom.`, 9, SOFT);
    }
  }
  if (report.photosRemoved > 0) {
    if (withPhotos.length > 0) w.y -= 12;
    const n = report.photosRemoved;
    w.paragraph(`${n} box ${n === 1 ? "photo was" : "photos were"} deleted 72 hours after upload to save space. The counts above are kept.`, 9, SOFT);
  }

  // Page numbers
  const pages = doc.getPages();
  pages.forEach((p, i) =>
    p.drawText(plain(`${invoice.invoiceNumber}   Page ${i + 1} of ${pages.length}`), { x: w.margin, y: 22, size: 7.5, font: w.font, color: SOFT }),
  );
  return Buffer.from(await doc.save());
}

/* ------------------------------------------------------------------ Excel */

const HEADER = { font: { bold: true, color: { argb: "FFFFFFFF" } }, fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF1A4FA3" } } } as const;

function styleHeader(sheet: ExcelJS.Worksheet) {
  const row = sheet.getRow(1);
  row.eachCell((c) => {
    c.font = HEADER.font;
    c.fill = HEADER.fill;
  });
  sheet.views = [{ state: "frozen", ySplit: 1 }];
}

function addProgressBars(sheet: ExcelJS.Worksheet, column: string, rows: number) {
  if (rows === 0) return;
  sheet.addConditionalFormatting({
    ref: `${column}2:${column}${rows + 1}`,
    rules: [{ type: "dataBar", priority: 1, minLength: 0, maxLength: 100, cfvo: [{ type: "num", value: 0 }, { type: "num", value: 1 }], color: { argb: "FF17724A" }, gradient: false } as ExcelJS.DataBarRuleType],
  });
}

export async function invoiceWorkbook(db: Collections, store: FileStore, actor: Actor, report: InvoiceReport): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  book.creator = "Stockroom";
  book.created = new Date();
  const { invoice, lines, receipts } = report;
  const sum = (k: "ordered" | "received" | "pending" | "excess") => lines.reduce((t, l) => t + l.balance[k], 0);

  const summary = book.addWorksheet("Summary");
  summary.columns = [{ width: 22 }, { width: 50 }];
  const rows: [string, string | number][] = [
    ["Invoice number", invoice.invoiceNumber],
    ["Supplier", invoice.supplier],
    ["Invoice date", formatDay(invoice.invoiceDate)],
    ["Status", invoice.status === "confirmed" ? "Confirmed" : "Not confirmed yet"],
    ["Ordered (units)", sum("ordered")],
    ["Received (units)", sum("received")],
    ["Pending (units)", sum("pending")],
    ["Excess (units)", sum("excess")],
    ["Report made", `${when(new Date())} by ${actor.name}`],
  ];
  rows.forEach(([k, v]) => {
    const row = summary.addRow([k, v]);
    row.getCell(1).font = { bold: true };
  });

  const productSheet = book.addWorksheet("Products");
  productSheet.columns = [
    { header: "Product code", key: "code", width: 18 },
    { header: "Description", key: "description", width: 34 },
    { header: "Invoice lines", key: "lines", width: 13 },
    { header: "Ordered", key: "ordered", width: 11 },
    { header: "Received", key: "received", width: 11 },
    { header: "Pending", key: "pending", width: 11 },
    { header: "Excess", key: "excess", width: 11 },
    { header: "Received share", key: "share", width: 16, style: { numFmt: "0%" } },
  ];
  for (const p of report.products) {
    productSheet.addRow({ code: p.productCode, description: p.description, lines: p.lineCount, ...p.balance, share: p.balance.ordered ? Math.min(p.balance.received / p.balance.ordered, 1) : 0 });
  }
  styleHeader(productSheet);
  addProgressBars(productSheet, "H", report.products.length);

  const lineSheet = book.addWorksheet("Invoice lines");
  lineSheet.columns = [
    { header: "#", key: "n", width: 5 },
    { header: "Product code", key: "code", width: 18 },
    { header: "Description", key: "description", width: 34 },
    { header: "Ordered", key: "ordered", width: 11 },
    { header: "Received", key: "received", width: 11 },
    { header: "Pending", key: "pending", width: 11 },
    { header: "Excess", key: "excess", width: 11 },
  ];
  for (const l of lines) lineSheet.addRow({ n: l.number, code: l.productCode, description: l.description, ...l.balance });
  styleHeader(lineSheet);

  const receiptSheet = book.addWorksheet("Receipts");
  receiptSheet.columns = [
    { header: "Photo", key: "photo", width: 20 },
    { header: "When", key: "when", width: 22 },
    { header: "By", key: "by", width: 18 },
    { header: "Delivery", key: "delivery", width: 16 },
    { header: "Product code", key: "code", width: 16 },
    { header: "Product name", key: "name", width: 24 },
    { header: "Boxes or bags", key: "boxes", width: 13 },
    { header: "Packed in", key: "packing", width: 10 },
    { header: "Units per box or bag", key: "perBox", width: 18 },
    { header: "Total units", key: "total", width: 11 },
    { header: "Invoice lines", key: "lines", width: 22 },
    { header: "Batch or lot", key: "batch", width: 14 },
    { header: "Barcode", key: "barcode", width: 18 },
    { header: "Status", key: "status", width: 26 },
  ];
  styleHeader(receiptSheet);
  let photos = 0;
  for (const r of receipts) {
    const row = receiptSheet.addRow({
      when: when(r.confirmedAt),
      by: r.confirmedBy,
      delivery: r.delivery,
      code: r.productCode,
      name: r.productName,
      boxes: r.boxes,
      packing: r.packing === "bags" ? "Bags" : "Boxes",
      perBox: r.unitsPerBox,
      total: r.total,
      lines: splitText(r),
      batch: r.batchCode,
      barcode: r.barcode,
      status: r.voided ? `Undone by ${r.voided.by}: ${r.voided.reason}` : "Counted",
    });
    const file = photos < MAX_PHOTOS ? await fileBytes(db, store, actor, r.fileId) : null;
    if (file && file.mime.startsWith("image/")) {
      try {
        const thumb = await sharp(await shrink(file.bytes, 320)).toBuffer({ resolveWithObject: true });
        const image = book.addImage({ buffer: thumb.data as unknown as ExcelJS.Buffer, extension: "jpeg" });
        const height = 96;
        const width = Math.round((thumb.info.width / thumb.info.height) * height);
        row.height = height * 0.78;
        receiptSheet.addImage(image, { tl: { col: 0.05, row: row.number - 1 + 0.05 }, ext: { width: Math.min(width, 140), height }, editAs: "oneCell" });
        photos++;
      } catch {
        // Leave the cell empty if the photo can't be read.
      }
    }
  }

  if (invoice.fileId) {
    const original = await fileBytes(db, store, actor, invoice.fileId);
    const sheet = book.addWorksheet("Invoice document");
    if (original?.mime.startsWith("image/")) {
      try {
        const shrunk = await sharp(await shrink(original.bytes, 1400)).toBuffer({ resolveWithObject: true });
        const image = book.addImage({ buffer: shrunk.data as unknown as ExcelJS.Buffer, extension: "jpeg" });
        const width = 700;
        sheet.addImage(image, { tl: { col: 0, row: 0 }, ext: { width, height: Math.round((shrunk.info.height / shrunk.info.width) * width) } });
      } catch {
        sheet.addRow(["The invoice image couldn't be read. Open it in Stockroom instead."]);
      }
    } else if (original) {
      sheet.addRow(["The invoice was uploaded as a PDF. Its pages are in the PDF report."]);
    }
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}

/** Every invoice and every product in one workbook, without photos. */
export async function summaryWorkbook(db: Collections, actor: Actor): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  book.creator = "Stockroom";
  const { invoices } = await listInvoices(db, actor, "");
  const sheet = book.addWorksheet("Invoices");
  sheet.columns = [
    { header: "Invoice number", key: "number", width: 20 },
    { header: "Supplier", key: "supplier", width: 34 },
    { header: "Invoice date", key: "date", width: 13 },
    { header: "Status", key: "status", width: 20 },
    { header: "Ordered", key: "ordered", width: 11 },
    { header: "Received", key: "received", width: 11 },
    { header: "Pending", key: "pending", width: 11 },
    { header: "Excess", key: "excess", width: 11 },
    { header: "Received share", key: "share", width: 16, style: { numFmt: "0%" } },
  ];
  const progress = { "not-started": "Nothing received yet", partial: "Partly received", complete: "All received", excess: "Too many received" };
  for (const i of invoices) {
    sheet.addRow({
      number: i.invoiceNumber,
      supplier: i.supplier,
      date: formatDay(i.invoiceDate),
      status: i.status === "draft" ? "Needs review" : progress[i.progress],
      ...i.totals,
      share: i.totals.ordered ? Math.min(i.totals.received / i.totals.ordered, 1) : 0,
    });
  }
  styleHeader(sheet);
  addProgressBars(sheet, "I", invoices.length);

  const productSheet = book.addWorksheet("Products");
  productSheet.columns = [
    { header: "Product code", key: "productCode", width: 18 },
    { header: "Description", key: "description", width: 34 },
    { header: "Invoices", key: "invoiceCount", width: 10 },
    { header: "Ordered", key: "ordered", width: 11 },
    { header: "Received", key: "received", width: 11 },
    { header: "Pending", key: "pending", width: 11 },
    { header: "Excess", key: "excess", width: 11 },
  ];
  for (const p of await products(db, actor)) productSheet.addRow(p);
  styleHeader(productSheet);
  return Buffer.from(await book.xlsx.writeBuffer());
}
