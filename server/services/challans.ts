import ExcelJS from "exceljs";
import { Binary, ObjectId, type AnyBulkWriteOperation, type ClientSession } from "mongodb";
import { parseCsv, parseRegister, type Cell, type ParsedChallan } from "../../shared/challanSheet";
import { roundQty } from "../../shared/quantity";
import { invalid, notFound, stamp, stampView, type Actor } from "../common";
import { supplierKey } from "../../shared/supplier";
import type { ChallanDoc, ChallanLineDoc, Collections, ProductDoc, Stamp } from "../db";
import { logosFor } from "./stock";

/**
 * Delivery challans, from the register finance keeps in Excel. The goods have already left with
 * the handwritten challan by the time a row is typed, so uploading the register takes them out of
 * stock. The whole register can be uploaded again at any time: each challan is matched by its
 * number and date and only what changed is applied, so nothing is taken out twice.
 *
 * A line only takes units out of stock when the product was received through Stockroom on or
 * before the challan's date, and the challan isn't for trial: goods out for trial ("for trial",
 * "will get back") come back, so they stay counted until finance changes the status. Goods sent before Stockroom recorded them came from stock it never
 * counted, so taking them out would make the count wrong.
 */

const SLACK = 1e-6;
const MAX_ROWS = 50_000;

/* ------------------------------------------------------------- reading */

/** The register's rows from an .xlsx or .csv file. */
export async function readRegister(bytes: Buffer): Promise<{ n: number; cells: Cell[] }[]> {
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0xd0cf11e0) {
    throw invalid("This is an old .xls file. Open it in Excel and save it as .xlsx (Excel Workbook) or CSV, then upload that.");
  }
  if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) return readWorkbook(bytes);
  const text = bytes.toString("utf8");
  if (text.includes("\u0000")) throw invalid("That file couldn't be read. Upload the register as an Excel .xlsx file or a CSV file.");
  return parseCsv(text)
    .slice(0, MAX_ROWS)
    .map((cells, i) => ({ n: i + 1, cells }));
}

async function readWorkbook(bytes: Buffer) {
  const book = new ExcelJS.Workbook();
  try {
    await book.xlsx.load(bytes as unknown as ArrayBuffer);
  } catch {
    throw invalid("That file couldn't be read as an Excel workbook. Save it as .xlsx and try again.");
  }
  // The first sheet that reads as a register: a workbook can also hold notes or summaries.
  let first: { n: number; cells: Cell[] }[] | null = null;
  for (const sheet of book.worksheets) {
    const rows: { n: number; cells: Cell[] }[] = [];
    sheet.eachRow({ includeEmpty: false }, (row, n) => {
      if (n > MAX_ROWS) return;
      const cells: Cell[] = [];
      for (let c = 1; c <= Math.max(row.cellCount, sheet.columnCount); c++) {
        const cell = row.getCell(c);
        // Excel repeats a merged cell's value in every cell it covers; only its first cell counts.
        cells.push(cell.isMerged && cell.master.address !== cell.address ? null : valueOf(cell.value));
      }
      rows.push({ n, cells });
    });
    first ??= rows;
    if (parseRegister(rows).challans.length > 0) return rows;
  }
  return first ?? [];
}

function valueOf(value: ExcelJS.CellValue): Cell {
  if (value === null || value === undefined) return null;
  if (value instanceof Date || typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "boolean") return String(value);
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((t) => t.text).join("");
    if ("result" in value) return valueOf(value.result as ExcelJS.CellValue);
    if ("text" in value) return String(value.text);
  }
  return null;
}

/* ------------------------------------------------------------ applying */

/** Calendar day in India of a moment, to compare with a challan's date. */
const indianDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

type Product = Pick<ProductDoc, "key" | "codes" | "firstReceivedAt">;

/** Which product each folded model is, preferring the one received under that very code. */
function productsByKey(products: Product[]) {
  const map = new Map<string, Product>();
  for (const p of products) for (const c of p.codes) if (!map.has(c) || p.key === `code:${c}`) map.set(c, p);
  return map;
}

function effectOf(challan: ParsedChallan, line: ParsedChallan["lines"][number], products: Map<string, Product>): Pick<ChallanLineDoc, "productKey" | "stock"> {
  const product = products.get(line.key);
  if (!product) return { productKey: null, stock: "not-received" };
  if (line.qty === null) return { productKey: product.key, stock: "unclear" };
  if (challan.date < indianDay(product.firstReceivedAt)) return { productKey: product.key, stock: "before-stock" };
  // Out for trial: still ours, still counted, until the register says it was billed.
  if (challan.statusKind === "trial") return { productKey: product.key, stock: "on-trial" };
  return { productKey: product.key, stock: "out" };
}

const linesOf = (challan: ParsedChallan, products: Map<string, Product>): ChallanLineDoc[] =>
  challan.lines.map((l) => ({ ...l, ...effectOf(challan, l, products) }));

const identityOf = (c: { number: string; date: string }) => `${c.number.toUpperCase().replace(/\s+/g, "")}|${c.date}`;

const headerOf = (c: ParsedChallan) => ({
  number: c.number,
  date: c.date,
  company: c.company,
  status: c.status,
  statusKind: c.statusKind,
  salesPerson: c.salesPerson,
});

const same = (a: ChallanDoc, header: ReturnType<typeof headerOf>, lines: ChallanLineDoc[]) =>
  JSON.stringify([headerOf(a as never), a.lines]) === JSON.stringify([header, lines]);

/**
 * Saves one challan and moves stock by the difference between what its lines should have taken
 * out and what the ledger says they took. Runs inside a transaction.
 */
export async function applyChallan(db: Collections, session: ClientSession, actor: Actor, at: Stamp, parsed: ParsedChallan, importId: ObjectId) {
  const teamId = actor.teamId;
  const identity = identityOf(parsed);
  const existing = await db.challans.findOne({ teamId, identity }, { session });
  const id = existing?._id ?? new ObjectId();
  const keys = parsed.lines.map((l) => l.key);
  const products = productsByKey(await db.products.find({ teamId, codes: { $in: keys } }, { session, projection: { key: 1, codes: 1, firstReceivedAt: 1 } }).toArray());
  const lines = linesOf(parsed, products);

  // What the ledger already took out for this challan, by line and product.
  const taken = new Map<string, number>();
  for (const g of await db.stockMoves
    .aggregate<{ _id: { line: string; product: string }; qty: number }>(
      [{ $match: { teamId, "source.challanId": id } }, { $group: { _id: { line: "$source.lineKey", product: "$productKey" }, qty: { $sum: "$qty" } } }],
      { session },
    )
    .toArray()) {
    taken.set(`${g._id.line}\u0000${g._id.product}`, -g.qty);
  }
  const wanted = new Map<string, number>();
  for (const l of lines) if (l.stock === "out" && l.productKey) wanted.set(`${l.key}\u0000${l.productKey}`, roundQty((wanted.get(`${l.key}\u0000${l.productKey}`) ?? 0) + l.qty!));

  let moved = false;
  for (const pair of new Set([...taken.keys(), ...wanted.keys()])) {
    const [lineKey, productKey] = pair.split("\u0000") as [string, string];
    const before = taken.get(pair) ?? 0;
    const delta = roundQty((wanted.get(pair) ?? 0) - before);
    if (Math.abs(delta) <= SLACK) continue;
    moved = true;
    await db.stockMoves.insertOne(
      {
        _id: new ObjectId(),
        teamId,
        productKey,
        locationId: null,
        qty: -delta,
        kind: before > SLACK ? "sent_out_changed" : "sent_out",
        sourceKey: `challan:${id.toHexString()}:${lineKey}:${productKey}:${importId.toHexString()}`,
        source: { challanId: id, lineKey },
        party: parsed.company,
        at,
        day: parsed.date,
      },
      { session },
    );
    await db.products.updateOne({ teamId, key: productKey }, { $inc: { onHand: -delta } }, { session });
    await db.stock.updateOne(
      { teamId, productKey, locationId: null },
      { $inc: { onHand: -delta }, $setOnInsert: { _id: new ObjectId(), firstReceivedAt: at.at } },
      { upsert: true, session },
    );
  }

  const header = headerOf(parsed);
  if (existing && !moved && same(existing, header, lines)) return "unchanged" as const;
  await db.challans.updateOne(
    { teamId, identity },
    { $set: { ...header, lines, importId, updated: at }, $setOnInsert: { _id: id, teamId, identity, created: at } },
    { upsert: true, session },
  );
  return existing ? ("changed" as const) : ("added" as const);
}

/**
 * Reads an uploaded register and brings challans and stock in line with it. Challans not in the
 * file are left as they are, so uploading only this month's rows is fine too.
 */
export async function importRegister(db: Collections, actor: Actor, bytes: Buffer, fileName: string) {
  const parsed = parseRegister(await readRegister(bytes));
  if (parsed.challans.length === 0) throw invalid(parsed.problems[0] ?? "No challans were found in that file.");
  const teamId = actor.teamId;
  const at = stamp(actor);
  const importId = new ObjectId();

  // Most rows of a long register haven't changed, and most old challans can't touch stock, so
  // only challans that might are written in a transaction; the rest are saved in one go.
  const [existing, products] = await Promise.all([
    db.challans.find({ teamId, identity: { $in: parsed.challans.map(identityOf) } }).toArray(),
    db.products.find({ teamId }, { projection: { key: 1, codes: 1, firstReceivedAt: 1 } }).toArray(),
  ]);
  const byIdentity = new Map(existing.map((c) => [c.identity, c]));
  const known = productsByKey(products);
  const counts = { added: 0, changed: 0, unchanged: 0 };
  const plain: AnyBulkWriteOperation<ChallanDoc>[] = [];
  for (const challan of parsed.challans) {
    const before = byIdentity.get(identityOf(challan));
    const lines = linesOf(challan, known);
    if (before && same(before, headerOf(challan), lines)) {
      counts.unchanged++;
      continue;
    }
    const touchesStock = lines.some((l) => l.stock === "out") || before?.lines.some((l) => l.stock === "out");
    if (touchesStock) {
      counts[await db.transaction((session) => applyChallan(db, session, actor, at, challan, importId))]++;
      continue;
    }
    plain.push({
      updateOne: {
        filter: { teamId, identity: identityOf(challan) },
        update: { $set: { ...headerOf(challan), lines, importId, updated: at }, $setOnInsert: { _id: new ObjectId(), teamId, identity: identityOf(challan), created: at } },
        upsert: true,
      },
    });
    counts[before ? "changed" : "added"]++;
  }
  if (plain.length) await db.challans.bulkWrite(plain, { ordered: false });

  await db.challanImports.insertOne({
    _id: importId,
    teamId,
    fileName: fileName.slice(0, 200),
    at,
    challans: parsed.challans.length,
    added: counts.added,
    changed: counts.changed,
    problems: parsed.problems.slice(0, 100),
    workbook: new Binary(bytes),
  });
  return { challans: parsed.challans.length, ...counts, problems: parsed.problems };
}

/* ---------------------------------------------------------------- views */

const unitsOf = (lines: ChallanLineDoc[], only?: ChallanLineDoc["stock"]) =>
  roundQty(lines.filter((l) => l.qty !== null && (!only || l.stock === only)).reduce((t, l) => t + l.qty!, 0));

export async function listChallans(db: Collections, actor: Actor) {
  const [challans, last] = await Promise.all([
    db.challans.find({ teamId: actor.teamId }).sort({ date: -1, _id: -1 }).limit(1000).toArray(),
    db.challanImports.findOne({ teamId: actor.teamId }, { sort: { "at.at": -1 }, projection: { workbook: 0 } }),
  ]);
  return {
    challans: challans.map((c) => ({
      id: c._id.toHexString(),
      number: c.number,
      date: c.date,
      company: c.company,
      status: c.status,
      statusKind: c.statusKind,
      salesPerson: c.salesPerson,
      lines: c.lines.length,
      units: unitsOf(c.lines),
      out: unitsOf(c.lines, "out"),
      onTrial: unitsOf(c.lines, "on-trial"),
      unclear: c.lines.filter((l) => l.stock === "unclear").length,
      models: c.lines.map((l) => l.model).join(" "),
    })),
    lastImport: last && { at: stampView(last.at), fileName: last.fileName, challans: last.challans, added: last.added, changed: last.changed, problems: last.problems },
  };
}

export async function getChallan(db: Collections, actor: Actor, id: ObjectId) {
  const c = await db.challans.findOne({ _id: id, teamId: actor.teamId });
  if (!c) throw notFound("This challan isn't in Stockroom.");
  // Each product's supplier, for lines that are products in stock.
  const keys = c.lines.flatMap((l) => (l.productKey ? [l.productKey] : []));
  const products = new Map((await db.products.find({ teamId: actor.teamId, key: { $in: keys } }, { projection: { key: 1, supplier: 1, name: 1 } }).toArray()).map((p) => [p.key, p]));
  const logos = await logosFor(db, actor.teamId, [...products.values()].map((p) => p.supplier));
  return {
    id: c._id.toHexString(),
    number: c.number,
    date: c.date,
    company: c.company,
    status: c.status,
    statusKind: c.statusKind,
    salesPerson: c.salesPerson,
    updated: stampView(c.updated),
    lines: c.lines.map((l) => {
      const product = l.productKey ? products.get(l.productKey) : undefined;
      const key = product ? supplierKey(product.supplier) : "";
      return {
        key: l.key,
        model: l.model,
        qty: l.qty,
        serials: l.serials,
        rows: l.rows,
        note: l.note,
        productKey: l.productKey,
        stock: l.stock,
        name: product?.name ?? "",
        supplier: product?.supplier ?? "",
        supplierKey: key,
        logo: logos.get(key) ?? null,
      };
    }),
  };
}
