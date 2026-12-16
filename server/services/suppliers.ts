import { Binary, ObjectId } from "mongodb";
import sharp from "sharp";
import { progressOf } from "../../shared/reconcile";
import { roundQty } from "../../shared/quantity";
import { supplierKey, websiteDomain } from "../../shared/supplier";
import { invalid, notFound, stamp, type Actor } from "../common";
import type { Collections, InvoiceDoc } from "../db";
import { readFileFor, type FileStore } from "./files";
import { receivedByLine, summarise, type InvoiceSummary } from "./invoices";

/**
 * Gets a company's icon for its web address. The app only ever asks Google's public favicon
 * service, never the company's own server, so a typed address can't make the server call
 * somewhere it shouldn't.
 */
export type LogoFetcher = (domain: string) => Promise<Buffer | null>;

export const googleFavicon: LogoFetcher = async (domain) => {
  const response = await fetch(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=256`, {
    signal: AbortSignal.timeout(8000),
    redirect: "follow",
  });
  if (!response.ok || !(response.headers.get("content-type") ?? "").startsWith("image/")) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  return bytes.length > 0 && bytes.length < 2_000_000 ? bytes : null;
};

const MAX_INVOICES = 2000;

/** A square PNG on a transparent background, the same size for every company. */
async function tidyLogo(bytes: Buffer, minimumSide: number): Promise<Buffer | null> {
  try {
    const image = sharp(bytes, { failOn: "none" });
    const { width = 0, height = 0 } = await image.metadata();
    // Google answers an unknown site with a tiny generic globe, which is worse than initials.
    if (Math.min(width, height) < minimumSide) return null;
    return await image.resize(160, 160, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
  } catch {
    return null;
  }
}

async function teamInvoices(db: Collections, actor: Actor) {
  const invoices = (await db.invoices
    .find({ teamId: actor.teamId, status: { $in: ["draft", "confirmed"] } })
    .project({ reading: 0 })
    .sort({ updatedAt: -1 })
    .limit(MAX_INVOICES)
    .toArray()) as InvoiceDoc[];
  const received = await receivedByLine(db, actor, invoices.map((i) => i._id));
  return invoices.map((i) => summarise(i, received));
}

/** The spelling used on most of a company's invoices. On a tie, normal capitals beat ALL CAPS, then the newest wins. */
function usualName(invoices: InvoiceSummary[]): string {
  const counts = new Map<string, number>();
  for (const i of invoices) counts.set(i.supplier.trim(), (counts.get(i.supplier.trim()) ?? 0) + 1);
  const shouty = (name: string) => (name === name.toUpperCase() ? 1 : 0);
  let best = "";
  for (const [name, n] of counts) {
    const m = counts.get(best) ?? 0;
    if (!best || n > m || (n === m && shouty(name) < shouty(best))) best = name;
  }
  return best || "Supplier not read yet";
}

function companyOf(key: string, invoices: InvoiceSummary[], doc: { website: string | null; logo: { at: Date } | null } | undefined) {
  const sum = (k: "ordered" | "received" | "pending" | "excess") => roundQty(invoices.reduce((t, i) => t + i.totals[k], 0));
  const confirmed = invoices.filter((i) => i.status === "confirmed");
  return {
    key,
    name: usualName(invoices),
    website: doc?.website ?? null,
    // Changes whenever the logo does, so browsers fetch a new one.
    logo: doc?.logo ? `/api/suppliers/${encodeURIComponent(key)}/logo?v=${doc.logo.at.getTime()}` : null,
    invoiceCount: invoices.length,
    toReview: invoices.length - confirmed.length,
    progress: progressOf(confirmed.map((i) => ({ ...i.totals }))),
    totals: { ordered: sum("ordered"), received: sum("received"), pending: sum("pending"), excess: sum("excess") },
    latest: invoices.map((i) => i.invoiceDate).filter(Boolean).sort().at(-1) ?? null,
  };
}

export async function listSuppliers(db: Collections, actor: Actor) {
  const invoices = await teamInvoices(db, actor);
  const groups = new Map<string, InvoiceSummary[]>();
  for (const i of invoices) groups.set(i.supplierKey, [...(groups.get(i.supplierKey) ?? []), i]);
  const docs = new Map((await db.suppliers.find({ teamId: actor.teamId }).project({ "logo.png": 0 }).toArray()).map((d) => [d.key as string, d]));
  return [...groups]
    .map(([key, list]) => companyOf(key, list, docs.get(key) as never))
    // Companies needing attention first, then the most recently invoiced.
    .sort((a, b) => b.toReview - a.toReview || (b.latest ?? "").localeCompare(a.latest ?? "") || a.name.localeCompare(b.name));
}

export async function getSupplier(db: Collections, actor: Actor, key: string) {
  const invoices = (await teamInvoices(db, actor)).filter((i) => i.supplierKey === key);
  if (invoices.length === 0) throw notFound("This supplier has no invoices in your team.");
  const doc = await db.suppliers.findOne({ teamId: actor.teamId, key }, { projection: { "logo.png": 0 } });
  return { ...companyOf(key, invoices, doc ?? undefined), invoices };
}

async function save(db: Collections, actor: Actor, key: string, change: { website?: string | null; logo?: { png: Binary; source: "website" | "upload"; at: Date } | null }) {
  await db.suppliers.updateOne(
    { teamId: actor.teamId, key },
    { $set: { ...change, updated: stamp(actor) }, $setOnInsert: { _id: new ObjectId(), teamId: actor.teamId, key, ...("website" in change ? {} : { website: null }), ...("logo" in change ? {} : { logo: null }) } },
    { upsert: true },
  );
}

async function requireSupplier(db: Collections, actor: Actor, key: string) {
  const known = (await teamInvoices(db, actor)).some((i) => i.supplierKey === key);
  if (!known) throw notFound("This supplier has no invoices in your team.");
}

/** Saves the website and fetches its logo. A website without a findable logo is still saved. */
export async function setWebsite(db: Collections, actor: Actor, key: string, website: string, fetchLogo: LogoFetcher) {
  await requireSupplier(db, actor, key);
  if (!website.trim()) {
    await save(db, actor, key, { website: null });
    return { logoFound: false };
  }
  const domain = websiteDomain(website);
  if (!domain) throw invalid("Enter a web address like autonics.com.");
  let png: Buffer | null = null;
  try {
    const raw = await fetchLogo(domain);
    png = raw && (await tidyLogo(raw, 32));
  } catch {
    png = null; // No network, or the service is down: keep the website, try again later.
  }
  const current = await db.suppliers.findOne({ teamId: actor.teamId, key }, { projection: { "logo.source": 1 } });
  // An uploaded logo is a person's choice and is never replaced by a fetched one.
  const keepUpload = current?.logo?.source === "upload";
  await save(db, actor, key, {
    website: domain,
    ...(!keepUpload && png && { logo: { png: new Binary(png), source: "website" as const, at: new Date() } }),
  });
  return { logoFound: png !== null };
}

export async function setLogoFromFile(db: Collections, store: FileStore, actor: Actor, key: string, fileId: string) {
  await requireSupplier(db, actor, key);
  const file = await readFileFor(db, store, actor, fileId);
  if (!file || !file.mime.startsWith("image/")) throw invalid("Choose a JPEG, PNG or WebP image for the logo.");
  const png = await tidyLogo(file.bytes, 1);
  if (!png) throw invalid("That image couldn't be read. Try another one.");
  await save(db, actor, key, { logo: { png: new Binary(png), source: "upload", at: new Date() } });
}

export async function removeLogo(db: Collections, actor: Actor, key: string) {
  await requireSupplier(db, actor, key);
  await save(db, actor, key, { logo: null });
}

export async function logoBytes(db: Collections, actor: Actor, key: string): Promise<Buffer | null> {
  const doc = await db.suppliers.findOne({ teamId: actor.teamId, key });
  return doc?.logo ? Buffer.from(doc.logo.png.buffer) : null;
}

export { supplierKey };
