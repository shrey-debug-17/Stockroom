import { TRPCError } from "@trpc/server";
import ExcelJS from "exceljs";
import { Binary, ObjectId } from "mongodb";
import { binName, capacity, fitsLayout, LIMITS, placeAll, rackCodes, suggestSize, type LayoutSize, type Placement } from "../../shared/layout";
import { roundQty } from "../../shared/quantity";
import { looseCode } from "../../shared/reconcile";
import { supplierKey } from "../../shared/supplier";
import { invalid, stamp, stampView, type Actor } from "../common";
import type { Collections, ProductDoc, WarehouseDoc } from "../db";
import { styleHeader } from "./documents";

/**
 * The rack layout for the 3D view. The app gives every product in stock a bin by itself; the owner
 * can download it as an Excel file, change the size or move products, and upload it again. The
 * team never sees or touches it.
 */

const ownerOnly = (actor: Actor) => {
  if (actor.role !== "owner") throw new TRPCError({ code: "FORBIDDEN", message: "Only the team owner can change the warehouse layout." });
};

const sameLayout = (a: { size: LayoutSize; placements: Placement[] }, b: { size: LayoutSize; placements: Placement[] }) =>
  JSON.stringify([a.size, a.placements]) === JSON.stringify([b.size, b.placements]);

const productsFor = (db: Collections, actor: Actor) =>
  db.products.find({ teamId: actor.teamId }, { projection: { key: 1, code: 1, name: 1, supplier: 1, codes: 1, onHand: 1 } }).toArray();

const forPlacing = (products: Pick<ProductDoc, "key" | "code" | "name" | "supplier">[]) =>
  products.map((p) => ({ key: p.key, supplierKey: supplierKey(p.supplier), code: p.code || p.name }));

/**
 * The layout with every product placed. New products are given a bin and saved, so a product
 * keeps its bin from then on.
 */
export async function currentLayout(db: Collections, actor: Actor) {
  const [doc, products] = await Promise.all([db.warehouses.findOne({ teamId: actor.teamId }), productsFor(db, actor)]);
  const start = doc?.size ?? suggestSize(products.length);
  const placed = placeAll(start, forPlacing(products), doc?.placements ?? []);
  if (!doc || !sameLayout(placed, doc)) {
    const now = new Date();
    // Saved only if nobody saved in the meantime; otherwise the next read places them.
    await db.warehouses
      .updateOne(
        { teamId: actor.teamId, version: doc?.version ?? 0 },
        {
          $set: { size: placed.size, placements: placed.placements, updatedAt: now },
          $inc: { version: 1 },
          $setOnInsert: { _id: new ObjectId(), uploaded: null, workbook: null },
        },
        { upsert: !doc },
      )
      .catch(() => undefined);
  }
  return { doc, products, size: placed.size, placements: placed.placements };
}

export async function layoutSummary(db: Collections, actor: Actor) {
  ownerOnly(actor);
  const { doc, size, placements } = await currentLayout(db, actor);
  return {
    size,
    racks: rackCodes(size).length,
    bins: capacity(size),
    used: placements.length,
    uploaded: doc?.uploaded ? { ...stampView(doc.uploaded), fileName: doc.uploaded.fileName } : null,
  };
}

/* ---------------------------------------------------------------- workbook */

const SETTINGS: { key: keyof LayoutSize; label: string; note: string }[] = [
  { key: "aisles", label: "Aisles", note: `1 to ${LIMITS.aisles}, named A, B, C…` },
  { key: "racksPerAisle", label: "Racks per aisle", note: `1 to ${LIMITS.racksPerAisle}, numbered 01, 02…` },
  { key: "shelvesPerRack", label: "Shelves per rack", note: `1 to ${LIMITS.shelvesPerRack}, counted from the floor` },
  { key: "binsPerShelf", label: "Bins per shelf", note: `1 to ${LIMITS.binsPerShelf}, counted from the left` },
];

export async function layoutWorkbook(db: Collections, actor: Actor): Promise<Buffer> {
  ownerOnly(actor);
  const { products, size, placements } = await currentLayout(db, actor);
  const book = new ExcelJS.Workbook();
  book.creator = "Stockroom";

  const about = book.addWorksheet("Read me");
  about.columns = [{ width: 100 }];
  for (const line of [
    "Warehouse layout for the 3D view in Stockroom.",
    "",
    "It only decides where products are drawn. Stock is counted from confirmed receipts and doesn't change when you edit this file.",
    "Every product in stock already has a bin. New products get one by themselves.",
    "",
    "To change it:",
    "1. On the Layout sheet, change how many aisles, racks, shelves and bins there are.",
    "2. On the Products sheet, change a product's Rack, Shelf or Bin. Leave all three empty to let Stockroom choose.",
    "3. Save, and upload the file on the Team page in Stockroom.",
    "",
    "Rules: a bin holds one product. Racks are named by aisle letter and number, like A01. Shelves count from the floor, bins from the left.",
    "If anything in the file doesn't fit, nothing is changed and Stockroom lists the rows to fix.",
  ]) {
    about.addRow([line]);
  }
  about.getRow(1).font = { bold: true, size: 14 };

  const layout = book.addWorksheet("Layout");
  layout.columns = [
    { header: "Setting", key: "label", width: 20 },
    { header: "Number", key: "value", width: 10 },
    { header: "Allowed", key: "note", width: 36 },
  ];
  for (const s of SETTINGS) layout.addRow({ label: s.label, value: size[s.key], note: s.note });
  styleHeader(layout);
  SETTINGS.forEach((s, i) => {
    layout.getCell(`B${i + 2}`).dataValidation = { type: "whole", operator: "between", formulae: [1, LIMITS[s.key]], allowBlank: false, showErrorMessage: true, error: s.note };
  });

  const sheet = book.addWorksheet("Products");
  sheet.columns = [
    { header: "Product code", key: "code", width: 26 },
    { header: "Product name", key: "name", width: 34 },
    { header: "Supplier", key: "supplier", width: 30 },
    { header: "In stock (units)", key: "onHand", width: 15 },
    { header: "Rack", key: "rack", width: 9 },
    { header: "Shelf", key: "shelf", width: 8 },
    { header: "Bin", key: "bin", width: 8 },
  ];
  const where = new Map(placements.map((p) => [p.productKey, p]));
  const rows = products
    .map((p) => ({ p, at: where.get(p.key) }))
    .sort((a, b) => (a.at && b.at ? binOrder(size, a.at) - binOrder(size, b.at) : 0));
  for (const { p, at } of rows) {
    sheet.addRow({ code: p.code, name: p.name, supplier: p.supplier, onHand: roundQty(p.onHand), rack: at?.rack ?? "", shelf: at?.shelf ?? "", bin: at?.bin ?? "" });
  }
  styleHeader(sheet);
  const last = Math.max(2, rows.length + 1);
  const racks = rackCodes(size).join(",");
  for (let r = 2; r <= last; r++) {
    // Excel's dropdown list holds 255 characters at most.
    if (racks.length <= 255) sheet.getCell(`E${r}`).dataValidation = { type: "list", formulae: [`"${racks}"`], allowBlank: true, showErrorMessage: true, error: "Pick a rack from the list." };
    sheet.getCell(`F${r}`).dataValidation = { type: "whole", operator: "between", formulae: [1, size.shelvesPerRack], allowBlank: true, showErrorMessage: true, error: `Shelves are 1 to ${size.shelvesPerRack}.` };
    sheet.getCell(`G${r}`).dataValidation = { type: "whole", operator: "between", formulae: [1, size.binsPerShelf], allowBlank: true, showErrorMessage: true, error: `Bins are 1 to ${size.binsPerShelf}.` };
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}

function binOrder(size: LayoutSize, p: Placement): number {
  const rack = rackCodes(size).indexOf(p.rack);
  return (rack * size.shelvesPerRack + (p.shelf - 1)) * size.binsPerShelf + (p.bin - 1);
}

/* ------------------------------------------------------------------ upload */

const MAX_ERRORS = 10;

function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((t) => t.text).join("").trim();
    if ("result" in value) return cellText(value.result as ExcelJS.CellValue);
    if ("text" in value) return String(value.text).trim();
    if (value instanceof Date) return value.toISOString();
    return "";
  }
  return String(value).trim();
}

const cellNumber = (value: ExcelJS.CellValue): number | null => {
  const text = cellText(value);
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : NaN;
};

function sheetNamed(book: ExcelJS.Workbook, name: string) {
  return book.worksheets.find((s) => s.name.trim().toLowerCase() === name.toLowerCase());
}

/** Reads an uploaded layout. Saves it only if every row fits; otherwise lists what to fix. */
export async function importLayout(db: Collections, actor: Actor, bytes: Buffer, fileName: string) {
  ownerOnly(actor);
  const book = new ExcelJS.Workbook();
  try {
    await book.xlsx.load(bytes as unknown as ArrayBuffer);
  } catch {
    throw invalid("That file couldn't be read as an Excel workbook. Download the layout again, change it, and upload the saved .xlsx file.");
  }
  const layoutSheet = sheetNamed(book, "Layout");
  const productSheet = sheetNamed(book, "Products");
  if (!layoutSheet || !productSheet) throw invalid("This isn't a Stockroom layout file: it needs the Layout and Products sheets. Download the layout and edit that file.");

  const problems: string[] = [];
  const size: Partial<LayoutSize> = {};
  layoutSheet.eachRow((row, n) => {
    if (n === 1) return;
    const label = cellText(row.getCell(1).value).toLowerCase();
    const setting = SETTINGS.find((s) => s.label.toLowerCase() === label);
    if (!setting) return;
    const value = cellNumber(row.getCell(2).value);
    if (value === null || !Number.isInteger(value) || value < 1 || value > LIMITS[setting.key]) {
      problems.push(`Layout sheet, ${setting.label}: use a whole number from 1 to ${LIMITS[setting.key]}.`);
    } else size[setting.key] = value;
  });
  for (const s of SETTINGS) if (size[s.key] === undefined && !problems.some((p) => p.includes(s.label))) problems.push(`Layout sheet: the ${s.label} row is missing.`);
  if (problems.length) throw invalid(problems.join(" "));
  const layout = size as LayoutSize;

  // Columns are found by their headings, so moving or adding columns is fine.
  const heads = new Map<string, number>();
  productSheet.getRow(1).eachCell((cell, col) => heads.set(cellText(cell.value).toLowerCase(), col));
  const column = (name: string) => heads.get(name);
  const [codeCol, rackCol, shelfCol, binCol] = [column("product code"), column("rack"), column("shelf"), column("bin")];
  if (!codeCol || !rackCol || !shelfCol || !binCol) throw invalid("The Products sheet needs the columns Product code, Rack, Shelf and Bin in its first row.");

  const products = await productsFor(db, actor);
  const byCode = new Map<string, (typeof products)[number]>();
  for (const p of products) for (const c of [p.code, ...p.codes]) if (looseCode(c)) byCode.set(looseCode(c), p);

  const chosen: (Placement & { row: number })[] = [];
  productSheet.eachRow((row, n) => {
    if (n === 1) return;
    const code = cellText(row.getCell(codeCol).value);
    const rack = cellText(row.getCell(rackCol).value).toUpperCase();
    const shelf = cellNumber(row.getCell(shelfCol).value);
    const bin = cellNumber(row.getCell(binCol).value);
    if (!code && !rack && shelf === null && bin === null) return;
    if (!code) return void problems.push(`Row ${n}: the product code is empty.`);
    const product = byCode.get(looseCode(code));
    if (!product) return void problems.push(`Row ${n}: no product with code ${code} is in stock.`);
    if (!rack && shelf === null && bin === null) return; // Stockroom chooses.
    const at = { rack, shelf: shelf ?? NaN, bin: bin ?? NaN };
    if (!fitsLayout(layout, at)) {
      const racks = rackCodes(layout);
      const why = !racks.includes(rack)
        ? `rack ${rack || "(empty)"} isn't in the layout, which has racks ${racks[0]} to ${racks.at(-1)}`
        : !(Number.isInteger(at.shelf) && at.shelf >= 1 && at.shelf <= layout.shelvesPerRack)
          ? `shelf must be 1 to ${layout.shelvesPerRack}`
          : `bin must be 1 to ${layout.binsPerShelf}`;
      return void problems.push(`Row ${n} (${code}): ${why}.`);
    }
    const same = chosen.find((c) => c.productKey === product.key);
    if (same) return void problems.push(`Rows ${same.row} and ${n} both list ${code}.`);
    const clash = chosen.find((c) => binName(c) === binName(at));
    if (clash) return void problems.push(`Rows ${clash.row} and ${n} both use bin ${binName(at)}. A bin holds one product.`);
    chosen.push({ productKey: product.key, ...at, row: n });
  });
  if (problems.length) {
    const more = problems.length > MAX_ERRORS ? ` And ${problems.length - MAX_ERRORS} more.` : "";
    throw invalid(`Nothing was changed. Fix these rows and upload again: ${problems.slice(0, MAX_ERRORS).join(" ")}${more}`);
  }

  const placed = placeAll(layout, forPlacing(products), chosen.map(({ row: _, ...p }) => p));
  const now = new Date();
  await db.warehouses.updateOne(
    { teamId: actor.teamId },
    {
      $set: {
        size: placed.size,
        placements: placed.placements,
        uploaded: { ...stamp(actor), fileName: fileName.slice(0, 200) },
        workbook: new Binary(bytes),
        updatedAt: now,
      },
      $inc: { version: 1 },
      $setOnInsert: { _id: new ObjectId() },
    },
    { upsert: true },
  );
  return {
    size: placed.size,
    placedByYou: chosen.length,
    placedByApp: placed.placements.length - chosen.length,
    grown: placed.grown,
  };
}

export type { WarehouseDoc };
