import { TRPCError } from "@trpc/server";
import { ObjectId, type ClientSession } from "mongodb";
import { roundQty } from "../../shared/quantity";
import { codesOf, stockIdentity, stockKey } from "../../shared/reconcile";
import { supplierKey } from "../../shared/supplier";
import { conflict, notFound, stampView, type Actor } from "../common";
import { isReceiptSource, type Collections, type InvoiceDoc, type ReceiptDoc, type Stamp, type StockMoveDoc } from "../db";

/**
 * Stock on hand. Confirmed receipts are what puts units into stock: confirming one adds its units
 * in the same transaction, and undoing it takes them out again. Every change is an entry in the
 * stockMoves ledger, and the balances in products and stock are kept equal to the ledger's sum.
 * Nothing else writes those three collections.
 */

const receivedKey = (r: { _id: ObjectId }) => `receipt:${r._id.toHexString()}`;
const voidedKey = (r: { _id: ObjectId }) => `receipt:${r._id.toHexString()}:voided`;
/** Rounding slack, so 0.1 + 0.2 still counts as 0.3. */
const SLACK = 1e-6;

type Invoice = Pick<InvoiceDoc, "_id" | "supplier" | "lines">;

function productOf(receipt: ReceiptDoc, invoice: Invoice) {
  const line = invoice.lines.find((l) => l._id.equals(receipt.invoiceLineId));
  const { code, name } = stockIdentity({ code: receipt.productCode, name: receipt.productName }, line ?? null);
  return {
    key: stockKey(code, name) || receivedKey(receipt),
    code,
    name,
    codes: codesOf(receipt.productCode, line?.productCode ?? "", line?.description ?? ""),
  };
}

const sourceOf = (r: ReceiptDoc): StockMoveDoc["source"] => ({ receiptId: r._id, invoiceId: r.invoiceId, batchId: r.batchId, photoId: r.photoId });

/**
 * Adds a confirmed receipt's units to stock, not yet put away in a bin. Does nothing if they are
 * in already. Call inside db.transaction, with the receipt's own confirmation as `at`.
 */
export async function receive(db: Collections, session: ClientSession, receipt: ReceiptDoc, invoice: Invoice, at: Stamp, backfilled = false): Promise<void> {
  const { teamId } = receipt;
  const sourceKey = receivedKey(receipt);
  if (await db.stockMoves.findOne({ teamId, sourceKey }, { session, projection: { _id: 1 } })) return;
  const product = productOf(receipt, invoice);
  const qty = roundQty(receipt.total);
  await db.stockMoves.insertOne(
    {
      _id: new ObjectId(),
      teamId,
      productKey: product.key,
      locationId: null,
      qty,
      kind: "received",
      sourceKey,
      source: sourceOf(receipt),
      party: invoice.supplier,
      at,
      ...(backfilled && { backfilled: true as const }),
    },
    { session },
  );
  const perBox = receipt.unitsPerBox > 0 ? receipt.unitsPerBox : null;
  await db.products.updateOne(
    { teamId, key: product.key },
    {
      $inc: { onHand: qty },
      $set: { supplier: invoice.supplier, ...(product.name && { name: product.name }), ...(perBox && { unitsPerBox: perBox }) },
      $setOnInsert: { _id: new ObjectId(), code: product.code, reserved: 0, ...(!product.name && { name: "" }), ...(!perBox && { unitsPerBox: 1 }) },
      $addToSet: { codes: { $each: product.codes }, supplierKeys: supplierKey(invoice.supplier) },
      $min: { firstReceivedAt: at.at },
      $max: { lastReceivedAt: at.at },
    },
    { upsert: true, session },
  );
  await db.stock.updateOne(
    { teamId, productKey: product.key, locationId: null },
    { $inc: { onHand: qty }, $min: { firstReceivedAt: at.at }, $setOnInsert: { _id: new ObjectId() } },
    { upsert: true, session },
  );
}

/**
 * Takes an undone receipt's units back out of stock. Refused when they are no longer all there.
 * Call inside db.transaction, with the undoing as `at`.
 */
export async function unreceive(db: Collections, session: ClientSession, receipt: ReceiptDoc, invoice: Invoice, at: Stamp, reason: string): Promise<void> {
  const { teamId } = receipt;
  // A receipt confirmed before stock was kept goes in first, so taking it out balances.
  await receive(db, session, receipt, invoice, receipt.confirmed, true);
  if (await db.stockMoves.findOne({ teamId, sourceKey: voidedKey(receipt) }, { session, projection: { _id: 1 } })) return;
  const inbound = await db.stockMoves.findOne({ teamId, sourceKey: receivedKey(receipt) }, { session });
  if (!inbound) throw new Error(`Stock entry for receipt ${receipt._id.toHexString()} is missing.`);
  const qty = inbound.qty;

  const product = await db.products.findOneAndUpdate(
    { teamId, key: inbound.productKey, $expr: { $gte: [{ $subtract: ["$onHand", "$reserved"] }, qty - SLACK] } },
    { $inc: { onHand: -qty } },
    { session },
  );
  if (!product) {
    const now = await db.products.findOne({ teamId, key: inbound.productKey }, { session });
    const free = now ? roundQty(now.onHand - now.reserved) : 0;
    throw conflict(`This receipt added ${qty} units, but only ${free} of them are still free in stock. Undo what used them first, then undo this receipt.`);
  }
  const place = await db.stock.updateOne(
    { teamId, productKey: inbound.productKey, locationId: inbound.locationId, onHand: { $gte: qty - SLACK } },
    { $inc: { onHand: -qty } },
    { session },
  );
  if (place.matchedCount === 0) throw conflict("Some of these units were moved after they were received. Move them back, then undo the receipt.");
  await db.stockMoves.insertOne(
    {
      _id: new ObjectId(),
      teamId,
      productKey: inbound.productKey,
      locationId: inbound.locationId,
      qty: -qty,
      kind: "receipt_voided",
      sourceKey: voidedKey(receipt),
      source: sourceOf(receipt),
      party: invoice.supplier,
      at,
      reason,
      ...(inbound.backfilled && { backfilled: true as const }),
    },
    { session },
  );
}

/**
 * Receipts that stock doesn't reflect yet: confirmed ones not added, and undone ones not taken
 * out. Normally none, except receipts confirmed before stock was kept.
 */
async function unsynced(db: Collections, filter: { teamId?: ObjectId }) {
  const keys = new Set(
    (await db.stockMoves.find({ ...filter, kind: { $in: ["received", "receipt_voided"] } }, { projection: { sourceKey: 1 } }).toArray()).map((m) => m.sourceKey),
  );
  const receipts = await db.receipts.find(filter).sort({ "confirmed.at": 1 }).toArray();
  return receipts.filter((r) => (r.status === "confirmed" ? !keys.has(receivedKey(r)) : keys.has(receivedKey(r)) && !keys.has(voidedKey(r))));
}

/**
 * Brings stock up to date with every receipt, for one team or all of them. Safe to run any number
 * of times, and at the same moment as receiving: each receipt is counted once.
 */
export async function addEarlierReceipts(db: Collections, teamId?: ObjectId): Promise<{ added: number; removed: number }> {
  const missing = await unsynced(db, teamId ? { teamId } : {});
  const ids = [...new Set(missing.map((r) => r.invoiceId.toHexString()))].map((id) => new ObjectId(id));
  const invoices = new Map(
    (await db.invoices.find({ _id: { $in: ids } }, { projection: { supplier: 1, lines: 1 } }).toArray()).map((i) => [i._id.toHexString(), i]),
  );
  let added = 0;
  let removed = 0;
  for (const r of missing) {
    const invoice = invoices.get(r.invoiceId.toHexString());
    if (!invoice) continue;
    const done = await db.transaction(async (session) => {
      // Read again inside: the receipt may have been undone since the list was made.
      const now = await db.receipts.findOne({ _id: r._id }, { session });
      if (!now) return null;
      if (now.status === "confirmed") {
        await receive(db, session, now, invoice, now.confirmed, true);
        return "added";
      }
      if (now.voided && (await db.stockMoves.findOne({ teamId: now.teamId, sourceKey: receivedKey(now) }, { session }))) {
        await unreceive(db, session, now, invoice, now.voided, now.voided.reason);
        return "removed";
      }
      return null;
    });
    if (done === "added") added++;
    if (done === "removed") removed++;
  }
  return { added, removed };
}

/* ------------------------------------------------------------------ views */

/** Units out for trial, by product: counted in stock, but at a customer for now. */
async function onTrialByProduct(db: Collections, teamId: ObjectId, productKey?: string) {
  const rows = await db.challans
    .aggregate<{ _id: string; qty: number }>([
      { $match: { teamId, "lines.stock": "on-trial" } },
      { $unwind: "$lines" },
      { $match: { "lines.stock": "on-trial", ...(productKey ? { "lines.productKey": productKey } : {}) } },
      { $group: { _id: "$lines.productKey", qty: { $sum: "$lines.qty" } } },
    ])
    .toArray();
  return new Map(rows.map((r) => [r._id, roundQty(r.qty)]));
}

/** Logo addresses for supplier names, by supplier key; suppliers without a logo are left out. */
export async function logosFor(db: Collections, teamId: ObjectId, names: string[]): Promise<Map<string, string>> {
  const keys = [...new Set(names.filter(Boolean).map(supplierKey))];
  if (keys.length === 0) return new Map();
  const found = await db.suppliers.find({ teamId, key: { $in: keys }, logo: { $ne: null } }, { projection: { key: 1, "logo.at": 1 } }).toArray();
  return new Map(found.map((s) => [s.key, `/api/suppliers/${encodeURIComponent(s.key)}/logo?v=${s.logo!.at.getTime()}`]));
}

export async function listStock(db: Collections, actor: Actor) {
  const [products, trial] = await Promise.all([db.products.find({ teamId: actor.teamId }).toArray(), onTrialByProduct(db, actor.teamId)]);
  const logos = await logosFor(db, actor.teamId, products.map((p) => p.supplier));
  const rows = products.map((p) => {
    const key = supplierKey(p.supplier);
    return {
      key: p.key,
      code: p.code,
      name: p.name,
      onHand: roundQty(p.onHand),
      reserved: roundQty(p.reserved),
      available: roundQty(p.onHand - p.reserved),
      onTrial: trial.get(p.key) ?? 0,
      supplier: p.supplier,
      supplierKey: key,
      otherSuppliers: Math.max(0, p.supplierKeys.length - 1),
      logo: logos.get(key) ?? null,
      unitsPerBox: p.unitsPerBox,
      lastReceivedAt: p.lastReceivedAt.toISOString(),
    };
  });
  // Below zero first (something to look into), then by supplier and code; none left go last.
  const rank = (n: number) => (n < 0 ? 0 : n > 0 ? 1 : 2);
  rows.sort((a, b) => rank(a.onHand) - rank(b.onHand) || a.supplier.localeCompare(b.supplier) || (a.code || a.name).localeCompare(b.code || b.name));
  return { products: rows, units: roundQty(rows.reduce((t, r) => t + r.onHand, 0)) };
}

export async function productStock(db: Collections, actor: Actor, key: string) {
  const product = await db.products.findOne({ teamId: actor.teamId, key });
  if (!product) throw notFound("This product isn't in stock. It may have been received under another code.");
  const [moves, trials] = await Promise.all([
    db.stockMoves.find({ teamId: actor.teamId, productKey: key }).sort({ "at.at": -1, _id: -1 }).limit(300).toArray(),
    db.challans.find({ teamId: actor.teamId, lines: { $elemMatch: { productKey: key, stock: "on-trial" } } }).sort({ date: -1 }).limit(100).toArray(),
  ]);
  const ids = (pick: (m: StockMoveDoc) => ObjectId | undefined) => [...new Set(moves.map(pick).filter(Boolean).map((id) => id!.toHexString()))].map((id) => new ObjectId(id));
  const receipt = (m: StockMoveDoc) => (isReceiptSource(m.source) ? m.source : null);
  const challan = (m: StockMoveDoc) => (isReceiptSource(m.source) ? null : m.source);
  const [invoices, batches, challans] = await Promise.all([
    db.invoices.find({ teamId: actor.teamId, _id: { $in: ids((m) => receipt(m)?.invoiceId) } }, { projection: { invoiceNumber: 1 } }).toArray(),
    db.batches.find({ teamId: actor.teamId, _id: { $in: ids((m) => receipt(m)?.batchId) } }, { projection: { name: 1 } }).toArray(),
    db.challans.find({ teamId: actor.teamId, _id: { $in: ids((m) => challan(m)?.challanId) } }, { projection: { number: 1 } }).toArray(),
  ]);
  const invoiceNumber = new Map(invoices.map((i) => [i._id.toHexString(), i.invoiceNumber]));
  const batchName = new Map(batches.map((b) => [b._id.toHexString(), b.name]));
  const challanNumber = new Map(challans.map((c) => [c._id.toHexString(), c.number]));
  return {
    key: product.key,
    code: product.code,
    name: product.name,
    codes: product.codes,
    onHand: roundQty(product.onHand),
    reserved: roundQty(product.reserved),
    available: roundQty(product.onHand - product.reserved),
    unitsPerBox: product.unitsPerBox,
    supplier: product.supplier,
    supplierKey: supplierKey(product.supplier),
    logo: (await logosFor(db, actor.teamId, [product.supplier])).get(supplierKey(product.supplier)) ?? null,
    suppliers: product.supplierKeys.length,
    firstReceivedAt: product.firstReceivedAt.toISOString(),
    /** Out for trial: counted in stock above, but at these customers for now. */
    trials: trials.map((c) => ({
      id: c._id.toHexString(),
      number: c.number,
      date: c.date,
      company: c.company,
      status: c.status,
      qty: roundQty(c.lines.filter((l) => l.productKey === key && l.stock === "on-trial").reduce((t, l) => t + (l.qty ?? 0), 0)),
    })),
    moves: moves.map((m) => {
      const r = receipt(m);
      const c = challan(m);
      return {
        id: m._id.toHexString(),
        kind: m.kind,
        qty: roundQty(m.qty),
        at: stampView(m.at),
        day: m.day ?? null,
        reason: m.reason ?? "",
        party: m.party,
        backfilled: m.backfilled === true,
        invoice: r ? { id: r.invoiceId.toHexString(), number: invoiceNumber.get(r.invoiceId.toHexString()) ?? "" } : null,
        batch: r ? { id: r.batchId.toHexString(), name: batchName.get(r.batchId.toHexString()) ?? "" } : null,
        challan: c ? { id: c.challanId.toHexString(), number: challanNumber.get(c.challanId.toHexString()) ?? "" } : null,
      };
    }),
  };
}

/**
 * Checks that stock can be trusted: each product's and each place's units equal what the ledger
 * adds up to, and every receipt is reflected exactly once.
 */
export async function checkStock(db: Collections, actor: Actor) {
  const teamId = actor.teamId;
  const [byProduct, byPlace, products, places, missing, confirmed] = await Promise.all([
    db.stockMoves.aggregate<{ _id: string; qty: number }>([{ $match: { teamId } }, { $group: { _id: "$productKey", qty: { $sum: "$qty" } } }]).toArray(),
    db.stockMoves
      .aggregate<{ _id: { p: string; l: ObjectId | null }; qty: number }>([{ $match: { teamId } }, { $group: { _id: { p: "$productKey", l: "$locationId" }, qty: { $sum: "$qty" } } }])
      .toArray(),
    db.products.find({ teamId }).toArray(),
    db.stock.find({ teamId }).toArray(),
    unsynced(db, { teamId }),
    db.receipts.countDocuments({ teamId, status: "confirmed" }),
  ]);
  const problems: string[] = [];
  const ledger = new Map(byProduct.map((g) => [g._id, g.qty]));
  const name = new Map(products.map((p) => [p.key, p.code || p.name]));
  for (const p of products) {
    const sum = ledger.get(p.key) ?? 0;
    if (Math.abs(p.onHand - sum) > SLACK) problems.push(`${p.code || p.name} shows ${roundQty(p.onHand)} units, but its history adds up to ${roundQty(sum)}.`);
    ledger.delete(p.key);
  }
  for (const key of ledger.keys()) problems.push(`${key.replace(/^\w+:/, "")} has stock history but no stock record.`);
  const placeSum = new Map(byPlace.map((g) => [`${g._id.p}|${g._id.l?.toHexString() ?? ""}`, g.qty]));
  for (const s of places) {
    const sum = placeSum.get(`${s.productKey}|${s.locationId?.toHexString() ?? ""}`) ?? 0;
    if (Math.abs(s.onHand - sum) > SLACK) problems.push(`${name.get(s.productKey) ?? s.productKey} shows ${roundQty(s.onHand)} units in one place, but its history there adds up to ${roundQty(sum)}.`);
  }
  const notAdded = missing.filter((r) => r.status === "confirmed").length;
  const notRemoved = missing.length - notAdded;
  if (notAdded) problems.push(`${notAdded} confirmed ${notAdded === 1 ? "receipt isn't" : "receipts aren't"} in stock yet.`);
  if (notRemoved) problems.push(`${notRemoved} undone ${notRemoved === 1 ? "receipt is" : "receipts are"} still counted in stock.`);
  return { ok: problems.length === 0, problems, receipts: confirmed, products: products.length, unsynced: missing.length };
}

/** For the owner: adds receipts that stock doesn't reflect yet. */
export async function fixStock(db: Collections, actor: Actor) {
  if (actor.role !== "owner") throw new TRPCError({ code: "FORBIDDEN", message: "Only the team owner can update stock from receipts." });
  return addEarlierReceipts(db, actor.teamId);
}
