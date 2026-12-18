import type { LabelRect } from "../../shared/labelFinder";
import { ObjectId, type WithId } from "mongodb";
import { parseLabel } from "../../shared/labelParser";
import { quantityFromLabel, roundQty, UNIT, type Packing } from "../../shared/quantity";
import type { BoxesSeen } from "../../shared/boxCount";
import { allocate, looseCode, productKey } from "../../shared/reconcile";
import { conflict, invalid, notFound, stamp, stampView, type Actor } from "../common";
import { isDuplicateKey, type BatchDoc, type Collections, type InvoiceDoc, type LabelFields, type PhotoDoc, type ReceiptDoc } from "../db";
import { findInvoice, lineViews, receivedByLine } from "./invoices";

/* ----------------------------------------------------------------- sample */

const SAMPLE_KEY = "sample-cstc-e80ln";

/** Adds the built-in example once per team. It is never linked, so it never touches a balance. */
export async function ensureSample(db: Collections, teamId: ObjectId): Promise<void> {
  const createdAt = new Date();
  const sample: Omit<PhotoDoc, "_id" | "teamId" | "seedKey"> = {
    batchId: new ObjectId(),
    fileId: null,
    sha256: null,
    state: "read",
    labelText: "",
    invoiceLineId: null,
    created: null,
    createdAt,
    productCode: "CSTC-E80LN",
    productName: "CURRENT TRANSFORMER (CT)",
    manufacturer: "Autonics",
    batchCode: "",
    barcode: "",
    ...quantityFromLabel({ quantity: 10, unit: "EA" }),
    unit: "EA",
  };
  const key = { teamId, seedKey: SAMPLE_KEY };
  await db.photos.updateOne(key, { $setOnInsert: sample }, { upsert: true }).catch((error: unknown) => {
    if (!isDuplicateKey(error)) throw error; // another sign-in added it at the same moment
  });
  const photo = await db.photos.findOne(key);
  if (!photo) return;
  await db.batches.updateOne(
    { _id: photo.batchId },
    { $setOnInsert: { teamId, name: "Sample label", invoiceId: null, sample: true, created: null, createdAt } },
    { upsert: true },
  );
}

/* ---------------------------------------------------------------- batches */

async function findBatch(db: Collections, actor: Actor, id: ObjectId): Promise<WithId<BatchDoc>> {
  const batch = await db.batches.findOne({ _id: id, teamId: actor.teamId });
  if (!batch) throw notFound("This receiving batch doesn't exist or belongs to another team.");
  return batch;
}

const invoiceRef = (i: InvoiceDoc) => ({
  id: i._id.toHexString(),
  supplier: i.supplier,
  invoiceNumber: i.invoiceNumber,
  status: i.status as "draft" | "confirmed",
});

export async function listBatches(db: Collections, actor: Actor, invoiceId: ObjectId | null) {
  const batches = await db.batches
    .find({ teamId: actor.teamId, ...(invoiceId && { invoiceId }) })
    .sort({ createdAt: -1 })
    .limit(200)
    .toArray();
  const ids = batches.map((b) => b._id);
  const linked = batches.flatMap((b) => (b.invoiceId ? [b.invoiceId] : []));
  const count = (rows: { _id: ObjectId; n: number }[]) => new Map(rows.map((r) => [r._id.toHexString(), r.n]));
  const [invoices, photos, receipts] = await Promise.all([
    db.invoices.find({ teamId: actor.teamId, _id: { $in: linked } }).toArray(),
    db.photos
      .aggregate<{ _id: ObjectId; n: number }>([
        { $match: { teamId: actor.teamId, batchId: { $in: ids }, state: { $ne: "discarded" } } },
        { $group: { _id: "$batchId", n: { $sum: 1 } } },
      ])
      .toArray()
      .then(count),
    db.receipts
      .aggregate<{ _id: ObjectId; n: number }>([
        { $match: { teamId: actor.teamId, batchId: { $in: ids }, status: "confirmed" } },
        { $group: { _id: "$batchId", n: { $sum: 1 } } },
      ])
      .toArray()
      .then(count),
  ]);
  const byId = new Map(invoices.map((i) => [i._id.toHexString(), i]));
  return batches.map((b) => {
    const id = b._id.toHexString();
    const invoice = b.invoiceId && byId.get(b.invoiceId.toHexString());
    const confirmed = receipts.get(id) ?? 0;
    return {
      id,
      name: b.name,
      sample: b.sample,
      createdAt: b.createdAt.toISOString(),
      invoice: invoice ? invoiceRef(invoice) : null,
      items: photos.get(id) ?? 0,
      confirmed,
      toReview: Math.max((photos.get(id) ?? 0) - confirmed, 0),
    };
  });
}

export async function createBatch(db: Collections, actor: Actor, name: string, invoiceId: ObjectId | null): Promise<string> {
  if (invoiceId) await findInvoice(db, actor, invoiceId);
  const created = stamp(actor);
  const _id = new ObjectId();
  await db.batches.insertOne({ _id, teamId: actor.teamId, name, invoiceId, sample: false, created, createdAt: created.at });
  return _id.toHexString();
}

export async function linkBatch(db: Collections, actor: Actor, batchId: ObjectId, invoiceId: ObjectId | null): Promise<void> {
  const batch = await findBatch(db, actor, batchId);
  if (batch.sample) throw conflict("The sample label stays unlinked so it can't affect a real invoice.");
  if (invoiceId) await findInvoice(db, actor, invoiceId);
  if (batch.invoiceId?.toHexString() === invoiceId?.toHexString()) return;
  if (await db.receipts.findOne({ teamId: actor.teamId, batchId, status: "confirmed" })) {
    throw conflict("Items in this batch are already confirmed against its invoice. Undo those receipts before changing the link.");
  }
  // Lines belong to one invoice, so old choices are cleared before the link moves.
  await db.photos.updateMany({ teamId: actor.teamId, batchId }, { $set: { invoiceLineId: null } });
  await db.batches.updateOne({ _id: batchId, teamId: actor.teamId }, { $set: { invoiceId } });
}

const labelFields = (d: LabelFields): LabelFields & { packing: Packing } => ({
  productCode: d.productCode,
  productName: d.productName,
  manufacturer: d.manufacturer,
  batchCode: d.batchCode,
  barcode: d.barcode,
  unitsPerBox: d.unitsPerBox,
  perBoxSource: d.perBoxSource,
  boxes: d.boxes,
  total: d.total,
  unit: d.unit,
  packing: d.packing ?? "boxes",
});

export async function getBatch(db: Collections, actor: Actor, id: ObjectId) {
  const batch = await findBatch(db, actor, id);
  const [invoice, photos, receipts] = await Promise.all([
    batch.invoiceId ? findInvoice(db, actor, batch.invoiceId) : null,
    db.photos.find({ teamId: actor.teamId, batchId: id, state: { $ne: "discarded" } }).sort({ createdAt: 1 }).toArray(),
    db.receipts.find({ teamId: actor.teamId, batchId: id }).sort({ "confirmed.at": 1 }).toArray(),
  ]);
  const copies = await copiesOf(db, actor, photos);
  const received = invoice ? await receivedByLine(db, actor, [invoice._id]) : new Map<string, number>();
  const fileIds = photos.flatMap((p) => (p.fileId ? [p.fileId] : []));
  const removed = new Set(
    (await db.files.find({ teamId: actor.teamId, _id: { $in: fileIds }, removedAt: { $exists: true } }, { projection: { _id: 1 } }).toArray()).map((f) =>
      f._id.toHexString(),
    ),
  );
  return {
    id: batch._id.toHexString(),
    name: batch.name,
    sample: batch.sample,
    createdAt: batch.createdAt.toISOString(),
    createdBy: batch.created?.name ?? null,
    invoice: invoice && { ...invoiceRef(invoice), lines: lineViews(invoice, received) },
    items: photos.map((p) => {
      const own = receipts.filter((r) => r.photoId.equals(p._id));
      const active = own.find((r) => r.status === "confirmed");
      return {
        id: p._id.toHexString(),
        fileId: p.fileId?.toHexString() ?? null,
        /** The photo's contents were deleted to save space; its reading and counts remain. */
        photoRemoved: p.fileId !== null && removed.has(p.fileId.toHexString()),
        state: p.state as "unread" | "read" | "edited",
        sample: p.seedKey !== undefined,
        boxesSeen: p.boxesSeen ?? null,
        duplicate: copies(p),
        // A confirmed item shows exactly what was confirmed.
        ...labelFields(active ?? p),
        invoiceLineId: (active?.invoiceLineId ?? p.invoiceLineId)?.toHexString() ?? null,
        receipt: active ? receiptView(active) : null,
        voided: own.filter((r) => r.status === "voided").map(receiptView),
      };
    }),
  };
}

function receiptView(r: ReceiptDoc) {
  return {
    id: r._id.toHexString(),
    status: r.status,
    total: r.total,
    unit: r.unit,
    invoiceLineId: r.invoiceLineId.toHexString(),
    allocations: (r.allocations ?? [{ invoiceLineId: r.invoiceLineId, qty: r.total }]).map((a) => ({ invoiceLineId: a.invoiceLineId.toHexString(), qty: a.qty })),
    confirmed: stampView(r.confirmed),
    voided: r.voided && { ...stampView(r.voided), reason: r.voided.reason },
  };
}

/* ----------------------------------------------------------------- photos */

async function findPhoto(db: Collections, actor: Actor, id: ObjectId): Promise<WithId<PhotoDoc>> {
  const photo = await db.photos.findOne({ _id: id, teamId: actor.teamId, state: { $ne: "discarded" } });
  if (!photo) throw notFound("This item doesn't exist or belongs to another team.");
  if (photo.seedKey) throw conflict("This is the built-in sample. It can't be changed or received.");
  return photo;
}

const activeReceipt = (db: Collections, actor: Actor, photoId: ObjectId) =>
  db.receipts.findOne({ teamId: actor.teamId, photoId, status: "confirmed" });

/**
 * Finds other items that use byte-for-byte the same photo, anywhere in the team, and whether
 * one of them has already been counted.
 */
async function copiesOf(db: Collections, actor: Actor, photos: PhotoDoc[]) {
  const prints = [...new Set(photos.flatMap((p) => (p.sha256 ? [p.sha256] : [])))];
  const same = await db.photos
    .find({ teamId: actor.teamId, sha256: { $in: prints }, state: { $ne: "discarded" } })
    .project<{ _id: ObjectId; sha256: string }>({ sha256: 1 })
    .toArray();
  const countedIds = await db.receipts.distinct("photoId", {
    teamId: actor.teamId,
    photoId: { $in: same.map((p) => p._id) },
    status: "confirmed",
  });
  const counted = new Set(countedIds.map((p) => p.toHexString()));
  return (photo: PhotoDoc) => {
    const others = same.filter((o) => o.sha256 === photo.sha256 && !o._id.equals(photo._id));
    return others.length > 0 ? { countedAlready: others.some((o) => counted.has(o._id.toHexString())) } : null;
  };
}

/** Adds a photographed item, or an item typed in by hand when fileId is null. */
export async function addPhoto(db: Collections, actor: Actor, batchId: ObjectId, fileId: ObjectId | null): Promise<string> {
  const batch = await findBatch(db, actor, batchId);
  if (batch.sample) throw conflict("Start a new batch for real deliveries. This one only holds the sample.");
  const file = fileId && (await db.files.findOne({ _id: fileId, teamId: actor.teamId }));
  if (fileId && !file) throw notFound("The uploaded photo wasn't found. Add it again.");
  if (file && !file.mime.startsWith("image/")) throw invalid("Product photos must be images, not PDFs.");
  const created = stamp(actor);
  const _id = new ObjectId();
  await db.photos.insertOne({
    _id,
    teamId: actor.teamId,
    batchId,
    fileId: file?._id ?? null,
    sha256: file?.sha256 ?? null,
    state: file ? "unread" : "edited",
    labelText: "",
    invoiceLineId: null,
    created,
    createdAt: created.at,
    productCode: "",
    productName: "",
    manufacturer: "",
    batchCode: "",
    barcode: "",
    ...quantityFromLabel(null),
    unit: UNIT,
  });
  return _id.toHexString();
}

/* ---------------------------------------------------------------- packing */

/**
 * The keys a product is remembered by: the code on its label, and the code and model number
 * on its invoice line, which are often different (a seller's item code and the maker's model).
 */
function packingKeys(codes: string[]): string[] {
  const keys = codes.map(looseCode).filter((k) => k.length >= 4);
  return [...new Set(keys)];
}

const lineCodes = (line: { productCode: string; description: string } | null) =>
  line ? [line.productCode, line.description.split(/\s+/)[0] ?? ""] : [];

async function isBagged(db: Collections, teamId: ObjectId, codes: string[]): Promise<boolean> {
  const keys = packingKeys(codes);
  return keys.length > 0 && (await db.products.countDocuments({ teamId, key: { $in: keys } }, { limit: 1 })) > 0;
}

/** Saving an item in bags remembers the product as bagged; saving it in boxes forgets that. */
async function rememberPacking(db: Collections, actor: Actor, packing: Packing, codes: string[]): Promise<void> {
  const keys = packingKeys(codes);
  if (keys.length === 0) return;
  if (packing === "boxes") {
    await db.products.deleteMany({ teamId: actor.teamId, key: { $in: keys } });
    return;
  }
  const set = stamp(actor);
  await db.products.bulkWrite(
    keys.map((key) => ({
      updateOne: {
        filter: { teamId: actor.teamId, key },
        update: { $set: { packing: "bags" as const, set }, $setOnInsert: { _id: new ObjectId(), teamId: actor.teamId, key } },
        upsert: true,
      },
    })),
  );
}

/** Stores an OCR and barcode reading. It never overwrites something a person edited. */
export async function applyLabelReading(
  db: Collections,
  actor: Actor,
  id: ObjectId,
  text: string,
  barcode: string,
  seen: BoxesSeen | null,
): Promise<void> {
  const photo = await findPhoto(db, actor, id);
  const found = parseLabel(text);
  // A product the team receives in bags isn't counted from the photo: what was found there is
  // other stickers on the bag and cartons in the background.
  const bags = await isBagged(db, actor.teamId, [found.productCode]);
  await db.photos.updateOne(
    { _id: photo._id, teamId: actor.teamId, state: { $in: ["unread", "read"] } },
    {
      $set: {
        productCode: found.productCode,
        productName: found.productName,
        manufacturer: found.manufacturer,
        batchCode: found.batchCode,
        barcode,
        ...quantityFromLabel(found.printed, bags ? 1 : (seen?.count ?? photo.boxes)),
        unit: UNIT,
        packing: bags ? "bags" : "boxes",
        boxesSeen: bags ? null : seen,
        labelText: text.slice(0, 5000),
        state: "read",
      },
    },
  );
}

export interface ItemInput extends Omit<LabelFields, "unit" | "packing"> {
  packing: Packing;
  photoId: ObjectId;
  invoiceLineId: ObjectId | null;
  marks?: LabelRect[] | null;
}

/** A person's marks replace what was found, drawn on the photo as it was taken. */
const marked = (input: ItemInput, photo: PhotoDoc) => {
  if (!input.marks || input.packing === "bags") return {};
  return {
    boxesSeen: { count: input.marks.length, by: "marked" as const, spots: input.marks.map(({ x, y, w, h }) => ({ x, y, w, h })), turns: 0 },
    // The first correction keeps what the app had found, so the app and a trained model can be compared.
    ...(photo.boxesSeen?.by !== "marked" && { autoSeen: { count: photo.boxesSeen?.count ?? 0, by: photo.boxesSeen?.by ?? "none" } }),
  };
};

function cleanFields(input: ItemInput): LabelFields {
  return {
    ...labelFields({ ...input, unit: UNIT }),
    packing: input.packing,
    unitsPerBox: roundQty(input.unitsPerBox),
    total: roundQty(input.total),
  };
}

/** Saves edits without counting anything. */
export async function saveItem(db: Collections, actor: Actor, input: ItemInput): Promise<void> {
  const photo = await findPhoto(db, actor, input.photoId);
  if (await activeReceipt(db, actor, photo._id)) throw conflict("This item is already confirmed. Undo the receipt before changing it.");
  const found = input.invoiceLineId ? await findLine(db, actor, photo, input.invoiceLineId) : null;
  await db.photos.updateOne(
    { _id: photo._id, teamId: actor.teamId },
    { $set: { ...cleanFields(input), ...marked(input, photo), invoiceLineId: input.invoiceLineId, state: "edited" } },
  );
  await rememberPacking(db, actor, input.packing, [input.productCode, ...lineCodes(found?.line ?? null)]);
}

async function findLine(db: Collections, actor: Actor, photo: PhotoDoc, lineId: ObjectId) {
  const batch = await findBatch(db, actor, photo.batchId);
  if (!batch.invoiceId) throw invalid("Link this batch to an invoice first.");
  const invoice = await findInvoice(db, actor, batch.invoiceId);
  const line = invoice.lines.find((l) => l._id.equals(lineId));
  if (!line) throw invalid("That line isn't on this batch's invoice. Choose the line again.");
  return { invoice, line };
}

export async function discardItem(db: Collections, actor: Actor, id: ObjectId): Promise<void> {
  const photo = await findPhoto(db, actor, id);
  if (await activeReceipt(db, actor, photo._id)) throw conflict("This item is confirmed. Undo the receipt before removing it.");
  await db.photos.updateOne({ _id: photo._id, teamId: actor.teamId }, { $set: { state: "discarded" } });
}

/* --------------------------------------------------------------- receipts */

/**
 * Counts an item against one exact invoice line. Sending it again, or twice at once, returns
 * the receipt that already exists: a unique index allows one active receipt per item.
 */
export async function confirmReceipt(db: Collections, actor: Actor, input: ItemInput, acceptDuplicate: boolean) {
  const photo = await findPhoto(db, actor, input.photoId);
  const existing = await activeReceipt(db, actor, photo._id);
  if (existing) return { alreadyConfirmed: true, receipt: receiptView(existing) };

  if (!input.invoiceLineId) throw invalid("Choose the invoice line this item belongs to.");
  const { invoice, line } = await findLine(db, actor, photo, input.invoiceLineId);
  if (invoice.status !== "confirmed") throw conflict("The invoice hasn't been confirmed yet. Review and confirm it first, then receive against it.");
  const fields = cleanFields(input);
  if (fields.total <= 0) throw invalid("The total must be above zero.");
  if (line.unit !== UNIT) {
    throw conflict(`This invoice line was saved in ${line.unit}. Reopen the invoice and enter its quantity in units first.`);
  }
  if (!acceptDuplicate && (await copiesOf(db, actor, [photo]))(photo)?.countedAlready) {
    throw conflict("This exact photo has already been counted. Tick the box to count it again only if it's a separate delivery.");
  }

  // The quantity is shared over every line of this product on the invoice, filling each in turn.
  const key = productKey({ id: line._id.toHexString(), productCode: line.productCode, description: line.description });
  const sameProduct = invoice.lines.filter(
    (l) => l.unit === UNIT && productKey({ id: l._id.toHexString(), productCode: l.productCode, description: l.description }) === key,
  );
  const received = await receivedByLine(db, actor, [invoice._id]);
  const parts = allocate(
    fields.total,
    sameProduct.map((l) => ({ id: l._id.toHexString(), pending: (l.orderedQty ?? 0) - (received.get(l._id.toHexString()) ?? 0) })),
  );

  const receipt: ReceiptDoc = {
    _id: new ObjectId(),
    teamId: actor.teamId,
    photoId: photo._id,
    batchId: photo.batchId,
    invoiceId: invoice._id,
    invoiceLineId: line._id,
    allocations: parts.map((p) => ({ invoiceLineId: new ObjectId(p.id), qty: p.qty })),
    status: "confirmed",
    ...fields,
    confirmed: stamp(actor),
    voided: null,
  };
  try {
    await db.receipts.insertOne(receipt);
  } catch (error) {
    const winner = isDuplicateKey(error) ? await activeReceipt(db, actor, photo._id) : null;
    if (!winner) throw error;
    return { alreadyConfirmed: true, receipt: receiptView(winner) };
  }
  await db.photos.updateOne({ _id: photo._id, teamId: actor.teamId }, { $set: { ...fields, ...marked(input, photo), invoiceLineId: line._id, state: "edited" } });
  await rememberPacking(db, actor, input.packing, [input.productCode, ...lineCodes(line)]);
  return { alreadyConfirmed: false, receipt: receiptView(receipt) };
}

/** Takes a receipt back out of the balance. The voided record stays as history. */
export async function voidReceipt(db: Collections, actor: Actor, photoId: ObjectId, reason: string): Promise<void> {
  const photo = await findPhoto(db, actor, photoId);
  await db.receipts.updateOne(
    { teamId: actor.teamId, photoId: photo._id, status: "confirmed" },
    { $set: { status: "voided", voided: { ...stamp(actor), reason } } },
  );
}
