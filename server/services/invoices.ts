import type { FileStore } from "./files";
import { ObjectId, type WithId } from "mongodb";
import { parseInvoice, type InvoiceText } from "../../shared/invoiceParser";
import { roundQty, UNIT } from "../../shared/quantity";
import { balanceOf, progressOf } from "../../shared/reconcile";
import { supplierKey } from "../../shared/supplier";
import { conflict, invalid, notFound, stamp, stampView, type Actor } from "../common";
import { isDuplicateKey, type Collections, type InvoiceDoc, type InvoiceLineDoc } from "../db";

export interface LineInput {
  id?: ObjectId | undefined;
  productCode: string;
  description: string;
  orderedQty: number | null;
}

export interface InvoiceInput {
  id: ObjectId;
  version: number;
  supplier: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  lines: LineInput[];
}

export const LIST_LIMIT = 100;

const fold = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const identityOf = (supplier: string, number: string) => `${fold(supplier)}|${fold(number)}`;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Confirmed quantities per invoice line, always added up from the receipts themselves. */
export async function receivedByLine(db: Collections, actor: Actor, invoiceIds: ObjectId[]): Promise<Map<string, number>> {
  const sums = await db.receipts
    .aggregate<{ _id: ObjectId; total: number }>([
      { $match: { teamId: actor.teamId, invoiceId: { $in: invoiceIds }, status: "confirmed" } },
      // Receipts made before splitting existed hold the whole total on their one line.
      { $project: { parts: { $ifNull: ["$allocations", [{ invoiceLineId: "$invoiceLineId", qty: "$total" }]] } } },
      { $unwind: "$parts" },
      { $group: { _id: "$parts.invoiceLineId", total: { $sum: "$parts.qty" } } },
    ])
    .toArray();
  return new Map(sums.map((s) => [s._id.toHexString(), roundQty(s.total)]));
}

export function lineViews(invoice: InvoiceDoc, received: Map<string, number>) {
  return invoice.lines.map((l) => ({
    id: l._id.toHexString(),
    productCode: l.productCode,
    description: l.description,
    orderedQty: l.orderedQty,
    unit: l.unit,
    balance: balanceOf(l.orderedQty ?? 0, received.get(l._id.toHexString()) ?? 0),
  }));
}

export async function findInvoice(db: Collections, actor: Actor, id: ObjectId): Promise<WithId<InvoiceDoc>> {
  const invoice = await db.invoices.findOne({ _id: id, teamId: actor.teamId, status: { $ne: "discarded" } });
  if (!invoice) throw notFound("This invoice doesn't exist or belongs to another team.");
  return invoice;
}

export type InvoiceSummary = ReturnType<typeof summarise>;

/** One row of an invoice list, with its totals across all lines. */
export function summarise(invoice: InvoiceDoc, received: Map<string, number>) {
  const balances = lineViews(invoice, received).map((l) => l.balance);
  const sum = (key: keyof (typeof balances)[number]) => roundQty(balances.reduce((t, b) => t + b[key], 0));
  return {
    id: invoice._id.toHexString(),
    status: invoice.status as "draft" | "confirmed",
    supplier: invoice.supplier,
    supplierKey: supplierKey(invoice.supplier),
    fromEmail: invoice.source?.kind === "email",
    invoiceNumber: invoice.invoiceNumber,
    invoiceDate: invoice.invoiceDate,
    lineCount: invoice.lines.length,
    progress: progressOf(balances),
    totals: { ordered: sum("ordered"), received: sum("received"), pending: sum("pending"), excess: sum("excess") },
  };
}

export async function listInvoices(db: Collections, actor: Actor, search: string) {
  const term = search.trim();
  const pattern = new RegExp(escapeRegex(term), "i");
  const invoices = await db.invoices
    .find({
      teamId: actor.teamId,
      status: { $in: ["draft", "confirmed"] },
      ...(term && {
        $or: [{ invoiceNumber: pattern }, { supplier: pattern }, { "lines.productCode": pattern }, { "lines.description": pattern }],
      }),
    })
    .project<WithId<Omit<InvoiceDoc, "reading">>>({ reading: 0 })
    .sort({ updatedAt: -1 })
    .limit(LIST_LIMIT + 1)
    .toArray();
  const shown = invoices.slice(0, LIST_LIMIT);
  const received = await receivedByLine(db, actor, shown.map((i) => i._id));
  return {
    more: invoices.length > LIST_LIMIT,
    invoices: shown.map((invoice) => summarise(invoice as InvoiceDoc, received)),
  };
}

export async function getInvoice(db: Collections, actor: Actor, id: ObjectId) {
  const invoice = await findInvoice(db, actor, id);
  const [received, file] = await Promise.all([
    receivedByLine(db, actor, [id]),
    invoice.fileId ? db.files.findOne({ _id: invoice.fileId, teamId: actor.teamId }) : null,
  ]);
  const sameFile = file && (await otherInvoiceWithFile(db, actor, invoice, file.sha256));
  return {
    id: invoice._id.toHexString(),
    status: invoice.status as "draft" | "confirmed",
    version: invoice.version,
    supplier: invoice.supplier,
    invoiceNumber: invoice.invoiceNumber,
    invoiceDate: invoice.invoiceDate,
    lines: lineViews(invoice, received),
    file: file && { id: file._id.toHexString(), mime: file.mime, name: file.originalName },
    duplicateFileOf: sameFile ? { id: sameFile._id.toHexString(), invoiceNumber: sameFile.invoiceNumber } : null,
    reading: invoice.reading && {
      supplier: invoice.reading.supplier,
      invoiceNumber: invoice.reading.invoiceNumber,
      invoiceDate: invoice.reading.invoiceDate,
      lines: invoice.reading.lines.map((l) => ({ lineId: l.lineId.toHexString(), productCode: l.productCode, orderedQty: l.orderedQty, printed: l.printed ?? null })),
      text: invoice.reading.text,
    },
    created: stampView(invoice.created),
    history: invoice.history.map((h) => ({ action: h.action, ...stampView(h) })),
    fromEmail: invoice.source ? { from: invoice.source.from, subject: invoice.source.subject, sentAt: invoice.source.sentAt?.toISOString() ?? null } : null,
  };
}

async function otherInvoiceWithFile(db: Collections, actor: Actor, invoice: InvoiceDoc, sha256: string) {
  const copies = await db.files.find({ teamId: actor.teamId, sha256 }).project<{ _id: ObjectId }>({ _id: 1 }).toArray();
  return db.invoices.findOne({
    teamId: actor.teamId,
    _id: { $ne: invoice._id },
    fileId: { $in: copies.map((c) => c._id) },
    status: { $ne: "discarded" },
  });
}

export async function createInvoice(db: Collections, actor: Actor, fileId: ObjectId | null, source?: InvoiceDoc["source"]): Promise<string> {
  if (fileId && !(await db.files.findOne({ _id: fileId, teamId: actor.teamId }))) throw notFound("The uploaded file wasn't found. Upload it again.");
  const now = new Date();
  const { insertedId } = await db.invoices.insertOne({
    _id: new ObjectId(),
    teamId: actor.teamId,
    status: "draft",
    version: 1,
    fileId,
    supplier: "",
    invoiceNumber: "",
    identity: "|",
    invoiceDate: null,
    lines: [],
    reading: null,
    created: stamp(actor),
    updatedAt: now,
    history: [],
    ...(source && { source }),
  });
  return insertedId.toHexString();
}

/**
 * Stores an OCR reading as suggestions on a draft. Values a person already typed are kept
 * unless they asked to replace them.
 */
export async function applyInvoiceReading(db: Collections, actor: Actor, id: ObjectId, text: InvoiceText, replace: boolean) {
  const invoice = await findInvoice(db, actor, id);
  if (invoice.status !== "draft") throw conflict("This invoice is already confirmed. Reopen it before reading the document again.");
  const found = parseInvoice(text);
  const supplier = replace ? found.supplier || invoice.supplier : invoice.supplier || found.supplier;
  const invoiceNumber = replace ? found.invoiceNumber || invoice.invoiceNumber : invoice.invoiceNumber || found.invoiceNumber;
  const hasReceipts = (await linesWithReceipts(db, actor, id)).size > 0;
  const useFoundLines = found.lines.length > 0 && !hasReceipts && (replace || invoice.lines.length === 0);
  // "5 Boxes" is not 5 units, so that quantity is left for a person to enter.
  const foundLines = found.lines.map((l) => {
    const printedElsewise = l.unit !== UNIT && l.orderedQty !== null;
    return {
      line: { _id: new ObjectId(), productCode: l.productCode, description: l.description, orderedQty: printedElsewise ? null : l.orderedQty, unit: UNIT },
      printed: printedElsewise ? { quantity: l.orderedQty!, unit: l.unit } : null,
    };
  });
  const lines = useFoundLines ? foundLines.map((f) => f.line) : invoice.lines;
  const result = await db.invoices.updateOne(
    { _id: id, teamId: actor.teamId, status: "draft", version: invoice.version },
    {
      $set: {
        supplier,
        invoiceNumber,
        identity: identityOf(supplier, invoiceNumber),
        invoiceDate: replace ? (found.invoiceDate ?? invoice.invoiceDate) : (invoice.invoiceDate ?? found.invoiceDate),
        lines,
        reading: {
          supplier: found.supplier,
          invoiceNumber: found.invoiceNumber,
          invoiceDate: found.invoiceDate,
          lines: useFoundLines
            ? foundLines.map(({ line, printed }) => ({ lineId: line._id, productCode: line.productCode, orderedQty: line.orderedQty, printed }))
            : (invoice.reading?.lines ?? []),
          text: text.full.slice(0, 20_000),
          at: new Date(),
        },
        updatedAt: new Date(),
      },
      $inc: { version: 1 },
    },
  );
  if (result.matchedCount === 0) throw staleInvoice();
}

const staleInvoice = () => conflict("Someone else changed this invoice. Reload it to see the latest version, then make your change again.");

export async function linesWithReceipts(db: Collections, actor: Actor, invoiceId: ObjectId): Promise<Set<string>> {
  const filter = { teamId: actor.teamId, invoiceId, status: "confirmed" as const };
  const [chosen, split] = await Promise.all([
    db.receipts.distinct("invoiceLineId", filter),
    db.receipts.distinct("allocations.invoiceLineId", filter),
  ]);
  return new Set([...chosen, ...split].map((i) => (i as ObjectId).toHexString()));
}

export async function saveInvoice(db: Collections, actor: Actor, input: InvoiceInput, confirm: boolean): Promise<void> {
  const current = await findInvoice(db, actor, input.id);
  if (current.status !== "draft") throw conflict("This invoice is confirmed. Reopen it to make changes.");
  if (current.version !== input.version) throw staleInvoice();

  const existing = new Map(current.lines.map((l) => [l._id.toHexString(), l]));
  const lines: InvoiceLineDoc[] = input.lines.map((l) => {
    if (l.id && !existing.has(l.id.toHexString())) throw staleInvoice();
    return {
      _id: l.id ?? new ObjectId(),
      productCode: l.productCode,
      description: l.description,
      orderedQty: l.orderedQty === null ? null : roundQty(l.orderedQty),
      unit: UNIT,
    };
  });
  const kept = new Map(lines.map((l) => [l._id.toHexString(), l]));
  if (kept.size !== lines.length) throw invalid("The same line was sent twice. Reload the invoice and try again.");
  for (const id of await linesWithReceipts(db, actor, input.id)) {
    const before = existing.get(id);
    const name = before?.productCode || before?.description || "A line";
    if (!kept.has(id)) throw conflict(`${name} already has confirmed receipts. Undo those receipts before removing the line.`);
    if (before && kept.get(id)!.unit !== before.unit) throw conflict(`${name} already has receipts counted in ${before.unit}. Undo them, then enter its quantity in units.`);
  }
  if (confirm) requireComplete(input, lines);

  try {
    const result = await db.invoices.updateOne(
      { _id: input.id, teamId: actor.teamId, status: "draft", version: input.version },
      {
        $set: {
          supplier: input.supplier,
          invoiceNumber: input.invoiceNumber,
          identity: identityOf(input.supplier, input.invoiceNumber),
          invoiceDate: input.invoiceDate,
          lines,
          updatedAt: new Date(),
          ...(confirm && { status: "confirmed" as const }),
        },
        $inc: { version: 1 },
        ...(confirm && { $push: { history: { action: "confirmed" as const, ...stamp(actor) } } }),
      },
    );
    if (result.matchedCount === 0) throw staleInvoice();
  } catch (error) {
    if (isDuplicateKey(error, "one_confirmed_copy_per_invoice")) {
      throw conflict(`Invoice ${input.invoiceNumber} from ${input.supplier} is already confirmed. Open that one instead of confirming it twice.`);
    }
    throw error;
  }
}

function requireComplete(input: InvoiceInput, lines: InvoiceLineDoc[]): void {
  const missing = [
    !input.supplier && "the supplier",
    !input.invoiceNumber && "the invoice number",
    !input.invoiceDate && "the invoice date",
    lines.length === 0 && "at least one order line",
  ].filter(Boolean);
  if (missing.length > 0) throw invalid(`Before confirming, add ${missing.join(", ")}.`);
  lines.forEach((l, i) => {
    if (!l.productCode && !l.description) throw invalid(`Line ${i + 1} needs a product code or a description.`);
    if (!l.orderedQty || l.orderedQty <= 0) throw invalid(`Line ${i + 1} needs an ordered quantity above zero.`);
  });
}

export async function reopenInvoice(db: Collections, actor: Actor, id: ObjectId): Promise<void> {
  await findInvoice(db, actor, id);
  await db.invoices.updateOne(
    { _id: id, teamId: actor.teamId, status: "confirmed" },
    {
      $set: { status: "draft", updatedAt: new Date() },
      $inc: { version: 1 },
      $push: { history: { action: "reopened", ...stamp(actor) } },
    },
  );
}

/** Hides a draft uploaded by mistake. The record and its file are kept. */
/**
 * Deletes an unconfirmed invoice. Its document is deleted too, so a personal PDF that came in
 * by mistake doesn't stay stored. The record stays, marked deleted, so the same email isn't
 * taken in again.
 */
export async function discardInvoice(db: Collections, store: FileStore, actor: Actor, id: ObjectId): Promise<void> {
  const invoice = await findInvoice(db, actor, id);
  if (invoice.status !== "draft") throw conflict("Only an unconfirmed invoice can be removed.");
  if (await db.batches.findOne({ teamId: actor.teamId, invoiceId: id })) {
    throw conflict("A receiving batch is linked to this invoice. Unlink the batch first.");
  }
  await db.invoices.updateOne(
    { _id: id, teamId: actor.teamId, status: "draft" },
    { $set: { status: "discarded", updatedAt: new Date() }, $inc: { version: 1 }, $push: { history: { action: "discarded", ...stamp(actor) } } },
  );
  if (invoice.fileId) {
    const [stillUsed, photo] = await Promise.all([
      db.invoices.findOne({ teamId: actor.teamId, fileId: invoice.fileId, status: { $ne: "discarded" } }, { projection: { _id: 1 } }),
      db.photos.findOne({ teamId: actor.teamId, fileId: invoice.fileId }, { projection: { _id: 1 } }),
    ]);
    if (!stillUsed && !photo) {
      const file = await db.files.findOneAndUpdate({ _id: invoice.fileId, teamId: actor.teamId, removedAt: { $exists: false } }, { $set: { removedAt: new Date() } });
      if (file) await store.remove(file.storageKey);
    }
  }
}
