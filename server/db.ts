import { Binary, GridFSBucket, MongoClient, MongoServerError, ObjectId, type ClientSession, type Collection, type Db } from "mongodb";
import type { BoxesSeen } from "../shared/boxCount";
import type { LayoutSize, Placement } from "../shared/layout";
import type { PerBoxSource } from "../shared/quantity";

export interface TeamDoc {
  _id: ObjectId;
  name: string;
  inviteCode: string;
  createdAt: Date;
  /** The key a mailbox script uses to send invoices in. Only its hash is kept. */
  intake?: {
    keyHash: string;
    created: Stamp;
    lastAt: Date | null;
    lastFrom: string;
  };
}

export interface UserDoc {
  _id: ObjectId;
  teamId: ObjectId;
  role: "owner" | "member";
  name: string;
  email: string;
  passwordHash: string;
  createdAt: Date;
}

export interface SessionDoc {
  /** SHA-256 of the cookie token, so a leaked database cannot be used to sign in. */
  _id: string;
  userId: ObjectId;
  expiresAt: Date;
}

/** Who did something. The name is copied so history stays readable later. */
export interface Stamp {
  userId: ObjectId;
  name: string;
  at: Date;
}

export interface FileDoc {
  _id: ObjectId;
  teamId: ObjectId;
  storageKey: string;
  sha256: string;
  mime: string;
  size: number;
  originalName: string;
  uploaded: Stamp;
  /** When the contents were deleted to save space. The record stays, so its fingerprint does too. */
  removedAt?: Date;
}

export interface InvoiceLineDoc {
  _id: ObjectId;
  productCode: string;
  description: string;
  orderedQty: number | null;
  /** Always "units" when saved now. Lines saved by the first version can hold another unit. */
  unit: string;
}

export interface InvoiceDoc {
  _id: ObjectId;
  teamId: ObjectId;
  status: "draft" | "confirmed" | "discarded";
  version: number;
  fileId: ObjectId | null;
  supplier: string;
  invoiceNumber: string;
  /** Folded supplier and number, used to stop the same invoice being confirmed twice. */
  identity: string;
  invoiceDate: string | null;
  /** Embedded so header and lines always save together. Line `_id`s never change. */
  lines: InvoiceLineDoc[];
  /** What OCR suggested, kept to show which values still match the machine reading. */
  reading: {
    supplier: string;
    invoiceNumber: string;
    invoiceDate: string | null;
    lines: { lineId: ObjectId; productCode: string; orderedQty: number | null; printed?: { quantity: number; unit: string } | null }[];
    text: string;
    at: Date;
  } | null;
  created: Stamp;
  updatedAt: Date;
  history: (Stamp & { action: "confirmed" | "reopened" | "discarded" })[];
  /** Set when the invoice arrived by email rather than being added in the app. */
  source?: { kind: "email"; from: string; subject: string; mailKey: string; sentAt: Date | null };
}

export interface BatchDoc {
  _id: ObjectId;
  teamId: ObjectId;
  name: string;
  invoiceId: ObjectId | null;
  sample: boolean;
  created: Stamp | null;
  createdAt: Date;
}

export interface LabelFields {
  productCode: string;
  productName: string;
  manufacturer: string;
  batchCode: string;
  barcode: string;
  unitsPerBox: number;
  perBoxSource: PerBoxSource;
  boxes: number;
  total: number;
  unit: string;
}

export interface PhotoDoc extends LabelFields {
  _id: ObjectId;
  teamId: ObjectId;
  batchId: ObjectId;
  /** Null for the built-in sample and for items entered without a photo. */
  fileId: ObjectId | null;
  /** Content fingerprint, used to flag the same photo uploaded twice. */
  sha256: string | null;
  state: "unread" | "read" | "edited" | "discarded";
  labelText: string;
  /** The product code as the phone read it, when it was replaced by the invoice's spelling. */
  readCode?: string;
  invoiceLineId: ObjectId | null;
  /** Labels counted in the photo, which set the suggested number of boxes. */
  boxesSeen?: BoxesSeen | null;
  /** What the app found by itself before a person corrected the count, to measure how well it does. */
  autoSeen?: { count: number; by: string };
  seedKey?: string;
  created: Stamp | null;
  createdAt: Date;
}

/** Receipts are only ever added or voided, never edited, so they double as the audit trail. */
export interface ReceiptDoc extends LabelFields {
  _id: ObjectId;
  teamId: ObjectId;
  photoId: ObjectId;
  batchId: ObjectId;
  invoiceId: ObjectId;
  /** The line chosen. The quantity itself is in `allocations`, except on receipts made before splitting. */
  invoiceLineId: ObjectId;
  /** How `total` was split over the lines of one product. */
  allocations?: { invoiceLineId: ObjectId; qty: number }[];
  status: "confirmed" | "voided";
  confirmed: Stamp;
  voided: (Stamp & { reason: string }) | null;
}

/** What a team keeps about one supplier. Invoices are matched to it by `supplierKey` of their supplier name. */
export interface SupplierDoc {
  _id: ObjectId;
  teamId: ObjectId;
  key: string;
  website: string | null;
  logo: { png: Binary; source: "website" | "upload"; at: Date } | null;
  updated: Stamp;
}

/**
 * One product in stock, across every supplier it was bought from. Products are told apart by
 * their code with look-alike characters folded (stockKey), so one model read two ways is one
 * product. Written only by services/stock.ts, inside transactions.
 */
export interface ProductDoc {
  _id: ObjectId;
  teamId: ObjectId;
  key: string;
  /** The code as first received, for showing. */
  code: string;
  name: string;
  /** Every code it was received under, folded: the label's, the invoice line's, the model in the description. */
  codes: string[];
  supplierKeys: string[];
  /** The supplier it last came from. */
  supplier: string;
  unitsPerBox: number;
  onHand: number;
  /** Held for challans not yet picked. Always 0 until dispatch is built. */
  reserved: number;
  firstReceivedAt: Date;
  lastReceivedAt: Date;
}

/** Units of one product in one place. `locationId` null means not put away in a bin yet. */
export interface StockDoc {
  _id: ObjectId;
  teamId: ObjectId;
  productKey: string;
  locationId: ObjectId | null;
  onHand: number;
  firstReceivedAt: Date;
}

/**
 * The stock ledger. Entries are only ever added: every balance in products and stock is the sum
 * of these, and a correction is a new entry. `sourceKey` is unique per team, so the same event
 * can never be counted twice.
 */
export interface StockMoveDoc {
  _id: ObjectId;
  teamId: ObjectId;
  productKey: string;
  locationId: ObjectId | null;
  /** Units, positive in, negative out. */
  qty: number;
  /** "sent_out" is a challan taking units out; "sent_out_changed" corrects it after the register changed. */
  kind: "received" | "receipt_voided" | "sent_out" | "sent_out_changed";
  sourceKey: string;
  source: ReceiptSource | ChallanSource;
  /** The supplier for a receipt, the company it went to for a challan. */
  party: string;
  /** When it was recorded and by whom: for a receipt, when it was confirmed or undone. */
  at: Stamp;
  /** For a challan, the day on it (YYYY-MM-DD). */
  day?: string;
  reason?: string;
  /** Added from a receipt confirmed before stock was kept. */
  backfilled?: true;
}

export interface ReceiptSource {
  receiptId: ObjectId;
  invoiceId: ObjectId;
  batchId: ObjectId;
  photoId: ObjectId;
}

export interface ChallanSource {
  challanId: ObjectId;
  /** The challan line, by its folded model. */
  lineKey: string;
}

export const isReceiptSource = (s: ReceiptSource | ChallanSource): s is ReceiptSource => "receiptId" in s;

/**
 * One product line on a challan. `stock` says what it did to stock: "out" took its units out;
 * the others didn't, because the product was never received through Stockroom, it went out
 * before Stockroom recorded the product, or the sheet doesn't give its quantity clearly.
 */
export interface ChallanLineDoc {
  key: string;
  model: string;
  qty: number | null;
  serials: string[];
  rows: number[];
  note: string;
  productKey: string | null;
  stock: "out" | "not-received" | "before-stock" | "unclear";
}

/** A delivery challan, from the register finance keeps in Excel. Goods have left when it is recorded. */
export interface ChallanDoc {
  _id: ObjectId;
  teamId: ObjectId;
  number: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Folded number and date, so uploading the register again updates rather than duplicates. */
  identity: string;
  company: string;
  status: string;
  statusKind: "billed" | "returned" | "used" | "other" | "none";
  salesPerson: string;
  lines: ChallanLineDoc[];
  importId: ObjectId;
  created: Stamp;
  updated: Stamp;
}

/** One upload of the challan register, with the file kept as it was sent. */
export interface ChallanImportDoc {
  _id: ObjectId;
  teamId: ObjectId;
  fileName: string;
  at: Stamp;
  challans: number;
  added: number;
  changed: number;
  problems: string[];
  workbook: Binary;
}

/**
 * The rack layout for the 3D view, one per team: its size and which product is drawn in which
 * bin. The owner edits it as an Excel file. It places products in the picture only.
 */
export interface WarehouseDoc {
  _id: ObjectId;
  teamId: ObjectId;
  size: LayoutSize;
  placements: Placement[];
  version: number;
  /** Who last uploaded a layout, or null while the app has set it alone. */
  uploaded: (Stamp & { fileName: string }) | null;
  /** The last workbook the owner uploaded, kept as it was sent. */
  workbook: Binary | null;
  updatedAt: Date;
}

export interface Collections {
  teams: Collection<TeamDoc>;
  users: Collection<UserDoc>;
  sessions: Collection<SessionDoc>;
  files: Collection<FileDoc>;
  invoices: Collection<InvoiceDoc>;
  batches: Collection<BatchDoc>;
  photos: Collection<PhotoDoc>;
  receipts: Collection<ReceiptDoc>;
  suppliers: Collection<SupplierDoc>;
  products: Collection<ProductDoc>;
  stock: Collection<StockDoc>;
  stockMoves: Collection<StockMoveDoc>;
  warehouses: Collection<WarehouseDoc>;
  challans: Collection<ChallanDoc>;
  challanImports: Collection<ChallanImportDoc>;
  /**
   * Runs `work` as one transaction: every write in it lands, or none does. Pass `session` to
   * every read and write inside. It is retried from the start on a write conflict, so it must
   * read what it needs again rather than rely on values from outside.
   */
  transaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T>;
}

function collectionsOf(client: MongoClient, db: Db): Collections {
  return {
    transaction: (work) =>
      client.withSession((session) =>
        session.withTransaction(() => work(session), { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" }),
      ),
    teams: db.collection("teams"),
    users: db.collection("users"),
    sessions: db.collection("sessions"),
    files: db.collection("files"),
    invoices: db.collection("invoices"),
    batches: db.collection("receivingBatches"),
    photos: db.collection("receivingPhotos"),
    receipts: db.collection("receipts"),
    suppliers: db.collection("suppliers"),
    products: db.collection("products"),
    stock: db.collection("stock"),
    stockMoves: db.collection("stockMoves"),
    warehouses: db.collection("warehouses"),
    challans: db.collection("challans"),
    challanImports: db.collection("challanImports"),
  };
}

/** Safe to run repeatedly: existing indexes are left alone. */
async function createIndexes(c: Collections): Promise<void> {
  await Promise.all([
    c.teams.createIndex({ inviteCode: 1 }, { unique: true }),
    c.users.createIndex({ email: 1 }, { unique: true }),
    c.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    c.sessions.createIndex({ userId: 1 }),
    c.files.createIndex({ teamId: 1, sha256: 1 }),
    c.invoices.createIndex({ teamId: 1, status: 1, updatedAt: -1 }),
    c.invoices.createIndex({ teamId: 1, invoiceNumber: 1 }),
    c.invoices.createIndex({ teamId: 1, "lines.productCode": 1 }),
    c.invoices.createIndex(
      { teamId: 1, identity: 1 },
      { unique: true, partialFilterExpression: { status: "confirmed" }, name: "one_confirmed_copy_per_invoice" },
    ),
    c.batches.createIndex({ teamId: 1, createdAt: -1 }),
    c.suppliers.createIndex({ teamId: 1, key: 1 }, { unique: true }),
    // The same email attachment, sent twice by the mailbox script, makes one invoice.
    c.invoices.createIndex({ teamId: 1, "source.mailKey": 1 }, { unique: true, partialFilterExpression: { "source.mailKey": { $exists: true } } }),
    c.teams.createIndex({ "intake.keyHash": 1 }, { unique: true, partialFilterExpression: { "intake.keyHash": { $exists: true } } }),
    c.batches.createIndex({ teamId: 1, invoiceId: 1 }),
    c.photos.createIndex({ teamId: 1, batchId: 1, createdAt: 1 }),
    c.photos.createIndex({ teamId: 1, sha256: 1 }),
    c.photos.createIndex(
      { teamId: 1, seedKey: 1 },
      { unique: true, partialFilterExpression: { seedKey: { $type: "string" } }, name: "one_sample_per_team" },
    ),
    c.receipts.createIndex({ teamId: 1, invoiceId: 1, invoiceLineId: 1, status: 1 }),
    c.receipts.createIndex({ teamId: 1, batchId: 1 }),
    // The guarantee behind "confirming twice never counts twice", even for simultaneous taps.
    c.receipts.createIndex(
      { photoId: 1 },
      { unique: true, partialFilterExpression: { status: "confirmed" }, name: "one_active_receipt_per_photo" },
    ),
    c.products.createIndex({ teamId: 1, key: 1 }, { unique: true }),
    c.products.createIndex({ teamId: 1, codes: 1 }),
    c.stock.createIndex({ teamId: 1, productKey: 1, locationId: 1 }, { unique: true }),
    // The guarantee behind "stock never counts the same event twice".
    c.stockMoves.createIndex({ teamId: 1, sourceKey: 1 }, { unique: true, name: "one_entry_per_event" }),
    c.stockMoves.createIndex({ teamId: 1, productKey: 1, "at.at": -1 }),
    c.warehouses.createIndex({ teamId: 1 }, { unique: true }),
    // Uploading the register again updates each challan instead of adding it twice.
    c.challans.createIndex({ teamId: 1, identity: 1 }, { unique: true }),
    c.challans.createIndex({ teamId: 1, date: -1 }),
    c.challanImports.createIndex({ teamId: 1, "at.at": -1 }),
    c.stockMoves.createIndex({ teamId: 1, "source.challanId": 1 }, { partialFilterExpression: { "source.challanId": { $exists: true } } }),
  ]);
}

export interface Database {
  /** Resolves once connected with indexes in place. A failed attempt is retried on the next call. */
  ready(): Promise<Collections>;
  ping(): Promise<void>;
  /** Holds file contents when FILE_STORE is "mongodb". */
  fileBucket(): GridFSBucket;
  close(): Promise<void>;
}

/** One pooled client for the whole process; requests share it. */
export function createDatabase(uri: string, dbName: string): Database {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, appName: "stockroom" });
  const collections = collectionsOf(client, client.db(dbName));
  let starting: Promise<Collections> | null = null;
  return {
    ready() {
      starting ??= client
        .connect()
        .then(() => createIndexes(collections))
        .then(() => collections)
        .catch((error: unknown) => {
          starting = null;
          throw error;
        });
      return starting;
    },
    async ping() {
      await client.db(dbName).command({ ping: 1 });
    },
    fileBucket: () => new GridFSBucket(client.db(dbName), { bucketName: "fileContents" }),
    close: () => client.close(),
  };
}

export function isDuplicateKey(error: unknown, index?: string): boolean {
  return error instanceof MongoServerError && error.code === 11000 && (!index || error.message.includes(index));
}
