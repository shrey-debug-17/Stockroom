import { ObjectId } from "mongodb";
import { groupLines, productKey } from "../../shared/reconcile";
import { roundQty } from "../../shared/quantity";
import { type Actor } from "../common";
import type { Collections, InvoiceDoc } from "../db";
import { findInvoice, lineViews, listInvoices, receivedByLine } from "./invoices";

const SHOWN = 6;

/** Things that need someone to act, with a few examples of each to open directly. */
export async function overview(db: Collections, actor: Actor) {
  const [{ invoices }, waiting, photos, active] = await Promise.all([
    listInvoices(db, actor, ""),
    db.batches.find({ teamId: actor.teamId, invoiceId: null, sample: false }).sort({ createdAt: -1 }).toArray(),
    db.photos
      .find({ teamId: actor.teamId, seedKey: { $exists: false }, state: { $ne: "discarded" } })
      .project<{ _id: ObjectId; batchId: ObjectId }>({ batchId: 1 })
      .toArray(),
    db.receipts.distinct("photoId", { teamId: actor.teamId, status: "confirmed" }),
  ]);
  const counted = new Set(active.map((id) => id.toHexString()));
  // Deliveries without an invoice are listed as waiting for one; they can't be counted yet.
  const unlinked = new Set(waiting.map((b) => b._id.toHexString()));
  const uncountedByBatch = new Map<string, number>();
  for (const p of photos) {
    if (counted.has(p._id.toHexString()) || unlinked.has(p.batchId.toHexString())) continue;
    const key = p.batchId.toHexString();
    uncountedByBatch.set(key, (uncountedByBatch.get(key) ?? 0) + 1);
  }
  const itemsByBatch = new Map<string, number>();
  for (const p of photos) itemsByBatch.set(p.batchId.toHexString(), (itemsByBatch.get(p.batchId.toHexString()) ?? 0) + 1);
  const batchNames = new Map(
    (
      await db.batches.find({ teamId: actor.teamId, sample: false, _id: { $in: [...uncountedByBatch.keys()].map((id) => new ObjectId(id)) } }).toArray()
    ).map((b) => [
      b._id.toHexString(),
      b.name,
    ]),
  );

  const confirmed = invoices.filter((i) => i.status === "confirmed");
  const pick = <T,>(list: T[]) => ({ count: list.length, shown: list.slice(0, SHOWN) });
  const ref = (i: (typeof invoices)[number]) => ({ id: i.id, invoiceNumber: i.invoiceNumber, supplier: i.supplier, totals: i.totals });
  return {
    toReview: pick(invoices.filter((i) => i.status === "draft").map(ref)),
    uncounted: pick(
      [...uncountedByBatch].filter(([id]) => batchNames.has(id)).map(([id, items]) => ({ id, name: batchNames.get(id)!, items })),
    ),
    waitingForInvoice: pick(
      waiting.filter((b) => itemsByBatch.has(b._id.toHexString())).map((b) => ({ id: b._id.toHexString(), name: b.name, items: itemsByBatch.get(b._id.toHexString())! })),
    ),
    excess: pick(confirmed.filter((i) => i.progress === "excess").map(ref)),
    pending: pick(confirmed.filter((i) => i.progress === "partial" || i.progress === "not-started").map(ref)),
  };
}

/** Every product across confirmed invoices, with its ordered and received units added up. */
export async function products(db: Collections, actor: Actor) {
  const invoices = await db.invoices.find({ teamId: actor.teamId, status: "confirmed" }).sort({ invoiceDate: -1 }).limit(1000).toArray();
  const received = await receivedByLine(db, actor, invoices.map((i) => i._id));
  const rows = new Map<string, { productCode: string; description: string; invoices: Set<string>; ordered: number; received: number; pending: number; excess: number }>();
  for (const invoice of invoices) {
    for (const line of lineViews(invoice, received)) {
      const key = productKey(line);
      const row = rows.get(key) ?? { productCode: line.productCode, description: line.description, invoices: new Set(), ordered: 0, received: 0, pending: 0, excess: 0 };
      row.description ||= line.description;
      row.invoices.add(invoice._id.toHexString());
      for (const k of ["ordered", "received", "pending", "excess"] as const) row[k] = roundQty(row[k] + line.balance[k]);
      rows.set(key, row);
    }
  }
  return [...rows.values()]
    .map(({ invoices: used, ...r }) => ({ ...r, invoiceCount: used.size }))
    .sort((a, b) => b.pending - a.pending || (a.productCode || a.description).localeCompare(b.productCode || b.description));
}

export interface ReportReceipt {
  status: "confirmed" | "voided";
  productCode: string;
  productName: string;
  batchCode: string;
  barcode: string;
  unitsPerBox: number;
  perBoxSource: string;
  boxes: number;
  /** "bags" when the count is of bags, not boxes. */
  packing: "boxes" | "bags";
  total: number;
  /** Line numbers (1-based) and quantities. */
  split: { line: number; qty: number }[];
  delivery: string;
  confirmedBy: string;
  confirmedAt: Date;
  voided: { by: string; at: Date; reason: string } | null;
  fileId: ObjectId | null;
}

/** Everything one invoice's report shows: header, lines, product groups, receipts and files. */
export async function invoiceReport(db: Collections, actor: Actor, id: ObjectId) {
  const invoice: InvoiceDoc = await findInvoice(db, actor, id);
  const [received, receipts, batches] = await Promise.all([
    receivedByLine(db, actor, [id]),
    db.receipts.find({ teamId: actor.teamId, invoiceId: id }).sort({ "confirmed.at": 1 }).toArray(),
    db.batches.find({ teamId: actor.teamId, invoiceId: id }).toArray(),
  ]);
  const photos = await db.photos.find({ teamId: actor.teamId, _id: { $in: receipts.map((r) => r.photoId) } }).toArray();
  const photoById = new Map(photos.map((p) => [p._id.toHexString(), p]));
  const gone = new Set(
    (
      await db.files
        .find({ teamId: actor.teamId, _id: { $in: photos.flatMap((p) => (p.fileId ? [p.fileId] : [])) }, removedAt: { $exists: true } }, { projection: { _id: 1 } })
        .toArray()
    ).map((f) => f._id.toHexString()),
  );
  const photoOf = (photoId: ObjectId) => {
    const fileId = photoById.get(photoId.toHexString())?.fileId ?? null;
    return fileId && !gone.has(fileId.toHexString()) ? fileId : null;
  };
  const batchName = new Map(batches.map((b) => [b._id.toHexString(), b.name]));
  const lineNumber = new Map(invoice.lines.map((l, i) => [l._id.toHexString(), i + 1]));
  const lines = lineViews(invoice, received);
  return {
    invoice: {
      id: invoice._id.toHexString(),
      status: invoice.status,
      supplier: invoice.supplier,
      invoiceNumber: invoice.invoiceNumber,
      invoiceDate: invoice.invoiceDate,
      fileId: invoice.fileId,
      createdBy: invoice.created.name,
      confirmed: [...invoice.history].reverse().find((h) => h.action === "confirmed") ?? null,
    },
    lines: lines.map((l, i) => ({ ...l, number: i + 1 })),
    /** How many box photos were deleted after 72 hours to save space. */
    photosRemoved: receipts.filter((r) => {
      const fileId = photoById.get(r.photoId.toHexString())?.fileId;
      return fileId && gone.has(fileId.toHexString());
    }).length,
    products: groupLines(lines).map((g) => ({ productCode: g.productCode, description: g.description, lineCount: g.lines.length, balance: g.balance })),
    receipts: receipts.map(
      (r): ReportReceipt => ({
        status: r.status,
        productCode: r.productCode,
        productName: r.productName,
        batchCode: r.batchCode,
        barcode: r.barcode,
        unitsPerBox: r.unitsPerBox,
        perBoxSource: r.perBoxSource,
        boxes: r.boxes,
        packing: r.packing ?? "boxes",
        total: r.total,
        split: (r.allocations ?? [{ invoiceLineId: r.invoiceLineId, qty: r.total }]).map((a) => ({
          line: lineNumber.get(a.invoiceLineId.toHexString()) ?? 0,
          qty: a.qty,
        })),
        delivery: batchName.get(r.batchId.toHexString()) ?? "",
        confirmedBy: r.confirmed.name,
        confirmedAt: r.confirmed.at,
        voided: r.voided && { by: r.voided.name, at: r.voided.at, reason: r.voided.reason },
        fileId: photoOf(r.photoId),
      }),
    ),
  };
}

export type InvoiceReport = Awaited<ReturnType<typeof invoiceReport>>;
