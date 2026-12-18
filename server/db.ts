import { Binary, GridFSBucket, MongoClient, MongoServerError, ObjectId, type Collection, type Db } from "mongodb";
import type { BoxesSeen } from "../shared/boxCount";
import type { Packing, PerBoxSource } from "../shared/quantity";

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
  /** Missing on items from before bags were handled: boxes. */
  packing?: Packing;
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

/** A product the team receives in bags, remembered by each code it was received under. */
export interface ProductDoc {
  _id: ObjectId;
  teamId: ObjectId;
  /** looseCode() of a product code, so OCR look-alikes (0 and O, 8 and B) find the same product. */
  key: string;
  packing: "bags";
  set: Stamp;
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
}

function collectionsOf(db: Db): Collections {
  return {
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
    c.products.createIndex({ teamId: 1, key: 1 }, { unique: true }),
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
  const collections = collectionsOf(client.db(dbName));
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
