import { createHash, randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { ObjectId } from "mongodb";
import { hasText, headingFromPdfItems, linesFromPdfItems } from "../../shared/pdfText";
import { stamp, type Actor } from "../common";
import { isDuplicateKey, type Collections, type TeamDoc } from "../db";
import { checkInvoice } from "../../shared/invoiceCheck";
import { saveFile, sniff, type FileStore } from "./files";
import { applyInvoiceReading, createInvoice } from "./invoices";

/**
 * Invoices sent in from a mailbox. A small script in the team's Gmail account posts each PDF
 * attachment with the team's email key; Stockroom never holds a Gmail password or token.
 *
 * The key is shown once when it is made and only its hash is stored, like a password.
 */
const KEY_PREFIX = "sr_mail_";
const hash = (key: string) => createHash("sha256").update(key).digest("hex");

export async function createIntakeKey(db: Collections, actor: Actor): Promise<string> {
  if (actor.role !== "owner") throw new TRPCError({ code: "FORBIDDEN", message: "Only the team owner can set up invoices from email." });
  const key = KEY_PREFIX + randomBytes(24).toString("base64url");
  await db.teams.updateOne({ _id: actor.teamId }, { $set: { intake: { keyHash: hash(key), created: stamp(actor), lastAt: null, lastFrom: "" } } });
  return key;
}

export async function removeIntakeKey(db: Collections, actor: Actor): Promise<void> {
  if (actor.role !== "owner") throw new TRPCError({ code: "FORBIDDEN", message: "Only the team owner can turn off invoices from email." });
  await db.teams.updateOne({ _id: actor.teamId }, { $unset: { intake: "" } });
}

export const intakeView = (team: TeamDoc | null) =>
  team?.intake
    ? {
        createdAt: team.intake.created.at.toISOString(),
        lastAt: team.intake.lastAt?.toISOString() ?? null,
        lastFrom: team.intake.lastFrom,
      }
    : null;

/** The team a key belongs to, or null for a wrong or turned-off key. */
export async function teamForKey(db: Collections, key: string): Promise<TeamDoc | null> {
  if (!key.startsWith(KEY_PREFIX) || key.length > 100) return null;
  return db.teams.findOne({ "intake.keyHash": hash(key) });
}

export interface MailDetails {
  /** The message and attachment, so the same attachment sent twice makes one invoice. */
  mailKey: string;
  from: string;
  subject: string;
  sentAt: Date | null;
  fileName: string;
  /** The sender is on the script's list of supplier addresses. */
  trusted: boolean;
}

export type IntakeResult =
  | { status: "created"; invoiceId: string; read: boolean }
  | { status: "duplicate"; invoiceId: string }
  | { status: "skipped"; reason: string };

export async function receiveInvoice(db: Collections, store: FileStore, team: TeamDoc, bytes: Buffer, mail: MailDetails): Promise<IntakeResult> {
  // Work done for email is signed as "Email", so the history shows how the invoice arrived.
  const actor: Actor = { userId: team._id, teamId: team._id, name: "Email", role: "member" };
  const sameMail = await db.invoices.findOne({ teamId: team._id, "source.mailKey": mail.mailKey }, { projection: { _id: 1 } });
  if (sameMail) return { status: "duplicate", invoiceId: sameMail._id.toHexString() };

  // Decided before storing anything, and nothing about a skipped mail is kept, so a personal
  // PDF leaves no trace here. The reason goes back to the script's own log only.
  const skip = async (reason: string): Promise<IntakeResult> => ({ status: "skipped", reason });
  if (sniff(bytes) !== "application/pdf") return skip("Only PDF invoices are taken from email.");
  let text = "";
  let heading = "";
  try {
    ({ text, heading } = await pdfText(bytes));
  } catch (error) {
    if ((error as Error).name === "PasswordException") return skip("It is password-protected, as bank and card statements are.");
    console.error(`Couldn't read the text of an emailed PDF: ${(error as Error).message}`);
  }
  if (hasText(text)) {
    const verdict = checkInvoice(text);
    if (!verdict.ok) return skip(verdict.reason);
  } else if (!mail.trusted) {
    // A scan can't be checked, so it is only taken from a supplier on the script's list.
    return skip("It is a scan, and the sender isn't on the script's list of suppliers (ONLY_FROM).");
  }

  // The same PDF forwarded or re-sent in another mail is still one invoice.
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const copies = await db.files.find({ teamId: team._id, sha256 }, { projection: { _id: 1 } }).toArray();
  const samePdf = copies.length
    ? await db.invoices.findOne({ teamId: team._id, fileId: { $in: copies.map((c) => c._id) }, status: { $ne: "discarded" } }, { projection: { _id: 1 } })
    : null;
  if (samePdf) return { status: "duplicate", invoiceId: samePdf._id.toHexString() };

  const file = await saveFile(db, store, actor, bytes, mail.fileName);
  let invoiceId: string;
  try {
    invoiceId = await createInvoice(db, actor, new ObjectId(file.id), {
      kind: "email",
      from: mail.from,
      subject: mail.subject,
      mailKey: mail.mailKey,
      sentAt: mail.sentAt,
    });
  } catch (error) {
    // Two runs of the script sent the same attachment at the same moment.
    if (!isDuplicateKey(error)) throw error;
    await removeFile(db, store, team, file.id);
    const winner = await db.invoices.findOne({ teamId: team._id, "source.mailKey": mail.mailKey }, { projection: { _id: 1 } });
    return { status: "duplicate", invoiceId: winner!._id.toHexString() };
  }

  // Invoices made by billing software carry their text, so they are filled in now. Scanned
  // ones are read on the phone when someone opens them.
  let read = false;
  if (hasText(text)) {
    try {
      await applyInvoiceReading(db, actor, new ObjectId(invoiceId), { full: text, heading }, false);
      read = true;
    } catch (error) {
      console.error(`Couldn't fill in an emailed invoice: ${(error as Error).message}`);
    }
    // Suppliers often send a fresh copy of an invoice already here. Its PDF differs byte
    // for byte, but it reads as the same supplier and invoice number.
    const same = read && (await sameInvoice(db, team, new ObjectId(invoiceId)));
    if (same) {
      await db.invoices.deleteOne({ _id: new ObjectId(invoiceId), teamId: team._id });
      await removeFile(db, store, team, file.id);
      return { status: "duplicate", invoiceId: same };
    }
  }
  await db.teams.updateOne({ _id: team._id }, { $set: { "intake.lastAt": new Date(), "intake.lastFrom": mail.from.slice(0, 200) } });
  return { status: "created", invoiceId, read };
}

async function removeFile(db: Collections, store: FileStore, team: TeamDoc, fileId: string) {
  const saved = await db.files.findOneAndDelete({ _id: new ObjectId(fileId), teamId: team._id });
  if (saved) await store.remove(saved.storageKey);
}

async function sameInvoice(db: Collections, team: TeamDoc, id: ObjectId): Promise<string | null> {
  const fresh = await db.invoices.findOne({ _id: id }, { projection: { identity: 1, supplier: 1, invoiceNumber: 1 } });
  if (!fresh?.supplier || !fresh.invoiceNumber) return null;
  const other = await db.invoices.findOne({ teamId: team._id, _id: { $ne: id }, identity: fresh.identity, status: { $ne: "discarded" } }, { projection: { _id: 1 } });
  return other?._id.toHexString() ?? null;
}

const MAX_PAGES = 20;

/** The digital text of a PDF, page by page, and its first page's heading. Scanned pages give nothing. */
async function pdfText(bytes: Buffer): Promise<{ text: string; heading: string }> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), disableFontFace: true, useSystemFonts: false, stopAtErrors: false });
  try {
    const pdf = await task.promise;
    let text = "";
    let heading = "";
    for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n++) {
      const page = await pdf.getPage(n);
      const { items } = await page.getTextContent();
      const pageText = linesFromPdfItems(items);
      if (hasText(pageText)) text += `${pageText}\n`;
      if (n === 1) heading = headingFromPdfItems(items, page.view[3]);
      page.cleanup();
    }
    return { text, heading };
  } finally {
    await task.destroy();
  }
}
