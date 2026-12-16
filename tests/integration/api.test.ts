import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTRPCClient, httpLink } from "@trpc/client";
import { MongoClient, type Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createApp, handleErrors } from "../../server/app";
import { createDatabase, type Database } from "../../server/db";
import type { AppRouter } from "../../server/router";
import { localFileStore, mongoFileStore } from "../../server/services/files";

const mongo = inject("mongo");
let base = "";
let server: Server;
let database: Database;
let storage: string;
let raw: Db;
let rawClient: MongoClient;

beforeAll(async () => {
  if (!mongo) return;
  storage = await mkdtemp(path.join(tmpdir(), "stockroom-"));
  database = createDatabase(mongo.uri, mongo.db);
  const app = createApp({ database, files: localFileStore(storage), production: true, cookieSecure: false });
  app.use(handleErrors);
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  rawClient = await MongoClient.connect(mongo.uri);
  raw = rawClient.db(mongo.db);
});

afterAll(async () => {
  if (!mongo) return;
  server.close();
  await database.close();
  await rawClient.close();
  await rm(storage, { recursive: true, force: true });
});

/** A browser stand-in: keeps its own cookie and talks to the API over HTTP. */
function person() {
  let cookie = "";
  const request = async (url: string, init: RequestInit = {}) => {
    const response = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), cookie } });
    const set = response.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return response;
  };
  const api = createTRPCClient<AppRouter>({
    links: [httpLink({ url: `${base}/api/trpc`, fetch: (url, init) => request(String(url), init as RequestInit) })],
  });
  return {
    api,
    request,
    cookie: () => cookie,
    async upload(bytes: Uint8Array, name = "photo.png") {
      const response = await request(`${base}/api/files`, { method: "POST", body: bytes as BodyInit, headers: { "x-file-name": name } });
      return { status: response.status, body: (await response.json()) as { id: string; message?: string } };
    },
  };
}
type Person = ReturnType<typeof person>;

let counter = 0;
async function signUp(inviteCode = ""): Promise<Person> {
  const p = person();
  counter++;
  await p.api.auth.register.mutate({ name: `Receiver ${counter}`, email: `r${counter}@example.test`, password: "a long password", teamName: "", inviteCode });
  return p;
}

const png = (seed: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, seed, seed >> 8, 1, 2, 3]);

async function confirmedInvoice(p: Person, number: string, lines = [{ productCode: "B2PB-B1D", description: "", orderedQty: 20 as number | null }]) {
  const id = await p.api.invoices.create.mutate({ fileId: null });
  await p.api.invoices.confirm.mutate({ id, version: 1, supplier: "Acme Pvt. Ltd.", invoiceNumber: number, invoiceDate: "2026-12-14", lines });
  return p.api.invoices.get.query({ id });
}

const item = (photoId: string, invoiceLineId: string | null, change = {}) => ({
  photoId, invoiceLineId, productCode: "B2PB-B1D", productName: "", manufacturer: "", batchCode: "", barcode: "",
  unitsPerBox: 10, perBoxSource: "printed" as const, boxes: 1, total: 10, ...change,
});

describe.skipIf(!mongo)("API on a real MongoDB", () => {
  it("turns invoice text into an editable draft, then keeps a person's corrections", async () => {
    const p = await signUp();
    const id = await p.api.invoices.create.mutate({ fileId: null });
    const text = {
      full: "Autonics Aut\nomation India Pvt. Ltd,\nGSTIN: 27ABCDE1234F1Z5\nInvoice No. Dated\nAUTO/26-27/3316 14-12-2026\nDescription HSN Quantity Rate Amount\n1 B2PB-B1D 85365090 20 Units 450.00 9,000.00\nTotal",
    };
    await p.api.invoices.applyReading.mutate({ id, replace: false, text });
    const draft = await p.api.invoices.get.query({ id });
    expect(draft).toMatchObject({ status: "draft", supplier: "Autonics Automation India Pvt. Ltd.", invoiceNumber: "AUTO/26-27/3316", invoiceDate: "2026-12-14" });
    expect(draft.lines).toMatchObject([{ productCode: "B2PB-B1D", orderedQty: 20, unit: "units" }]);

    const lines = draft.lines.map(({ balance: _, ...l }) => ({ ...l, orderedQty: 24 }));
    await p.api.invoices.save.mutate({ id, version: draft.version, supplier: "Corrected Name", invoiceNumber: draft.invoiceNumber, invoiceDate: draft.invoiceDate, lines });
    await p.api.invoices.applyReading.mutate({ id, replace: false, text });
    const after = await p.api.invoices.get.query({ id });
    expect(after.supplier).toBe("Corrected Name");
    expect(after.lines[0]).toMatchObject({ id: draft.lines[0]!.id, orderedQty: 24 });
  });

  it("refuses to confirm an incomplete invoice, a stale copy, or the same invoice twice", async () => {
    const p = await signUp();
    const id = await p.api.invoices.create.mutate({ fileId: null });
    const good = { id, version: 1, supplier: "Acme Pvt. Ltd.", invoiceNumber: "D-1", invoiceDate: "2026-12-14", lines: [{ productCode: "X-1", description: "", orderedQty: 5 }] };
    await expect(p.api.invoices.confirm.mutate({ ...good, lines: [] })).rejects.toThrow(/at least one order line/);
    await expect(p.api.invoices.confirm.mutate({ ...good, lines: [{ ...good.lines[0]!, orderedQty: null }] })).rejects.toThrow(/above zero/);
    await expect(p.api.invoices.confirm.mutate({ ...good, invoiceDate: "2026-02-30" })).rejects.toThrow(/valid invoice date/);
    await expect(p.api.invoices.confirm.mutate({ ...good, version: 7 })).rejects.toThrow(/Someone else changed/);
    await p.api.invoices.confirm.mutate(good);
    const copy = await p.api.invoices.create.mutate({ fileId: null });
    await expect(p.api.invoices.confirm.mutate({ ...good, id: copy, supplier: "ACME PVT LTD" })).rejects.toThrow(/already confirmed/);
  });

  it("counts a receipt once, on its exact line, even when confirmed many times at once", async () => {
    const p = await signUp();
    const line = { productCode: "B2PB-B1D", description: "", orderedQty: 20 };
    const invoice = await confirmedInvoice(p, "R-1", [line, line]);
    const [first, second] = invoice.lines;
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Dock 1", invoiceId: invoice.id });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: null });

    await p.api.receiving.saveItem.mutate(item(photoId, first!.id, { boxes: 3, total: 30 }));
    expect((await p.api.invoices.get.query({ id: invoice.id })).lines[0]!.balance.received).toBe(0);

    const input = { ...item(photoId, first!.id, { boxes: 3, total: 30 }), acceptDuplicate: false };
    const results = await Promise.all(Array.from({ length: 8 }, () => p.api.receiving.confirm.mutate(input)));
    expect(results.filter((r) => !r.alreadyConfirmed)).toHaveLength(1);
    expect(new Set(results.map((r) => r.receipt.id)).size).toBe(1);

    const after = await p.api.invoices.get.query({ id: invoice.id });
    expect(after.lines.find((l) => l.id === first!.id)!.balance).toEqual({ ordered: 20, received: 30, pending: 0, excess: 10 });
    expect(after.lines.find((l) => l.id === second!.id)!.balance).toEqual({ ordered: 20, received: 0, pending: 20, excess: 0 });
  });

  it("undoes a receipt, keeps its history, and lets the item be confirmed again", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "R-2");
    const lineId = invoice.lines[0]!.id;
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Dock 1", invoiceId: invoice.id });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: null });
    const input = { ...item(photoId, lineId), acceptDuplicate: false };
    await p.api.receiving.confirm.mutate(input);
    await expect(p.api.receiving.saveItem.mutate(item(photoId, lineId))).rejects.toThrow(/already confirmed/);
    await p.api.receiving.void.mutate({ photoId, reason: "Miscounted" });
    await p.api.receiving.confirm.mutate({ ...input, boxes: 2, total: 20 });
    const [view] = (await p.api.receiving.batch.query({ id: batchId })).items;
    expect(view!.receipt).toMatchObject({ total: 20, confirmed: { name: expect.stringMatching(/^Receiver/) } });
    expect(view!.voided).toMatchObject([{ total: 10, voided: { reason: "Miscounted" } }]);
    expect((await p.api.invoices.get.query({ id: invoice.id })).lines[0]!.balance).toMatchObject({ received: 20, pending: 0 });
  });

  it("blocks receipts that are unlinked, on a draft invoice, or on another invoice's line", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "R-3");
    const other = await confirmedInvoice(p, "R-4");
    const lineId = invoice.lines[0]!.id;
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Waiting", invoiceId: null });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: null });
    const send = (change = {}) => p.api.receiving.confirm.mutate({ ...item(photoId, lineId), acceptDuplicate: false, ...change });
    await expect(send({ invoiceLineId: null })).rejects.toThrow(/Choose the invoice line/);
    await expect(send()).rejects.toThrow(/Link this batch/);
    await p.api.receiving.linkBatch.mutate({ batchId, invoiceId: invoice.id });
    await expect(send({ invoiceLineId: other.lines[0]!.id })).rejects.toThrow(/isn't on this batch's invoice/);
    await expect(send({ total: 0 })).rejects.toThrow(/above zero/);
    await p.api.invoices.reopen.mutate({ id: invoice.id });
    await expect(send()).rejects.toThrow(/hasn't been confirmed/);
    expect((await p.api.invoices.get.query({ id: invoice.id })).lines[0]!.balance.received).toBe(0);
  });

  it("protects invoice lines and batch links that already have receipts", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "R-5");
    const line = invoice.lines[0]!;
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Dock", invoiceId: invoice.id });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: null });
    await p.api.receiving.confirm.mutate({ ...item(photoId, line.id), acceptDuplicate: false });
    await expect(p.api.receiving.linkBatch.mutate({ batchId, invoiceId: null })).rejects.toThrow(/Undo those receipts/);
    await p.api.invoices.reopen.mutate({ id: invoice.id });
    const open = await p.api.invoices.get.query({ id: invoice.id });
    const save = (lines: object[]) =>
      p.api.invoices.save.mutate({ id: open.id, version: open.version, supplier: open.supplier, invoiceNumber: open.invoiceNumber, invoiceDate: open.invoiceDate, lines: lines as never });
    const { balance: _, ...plain } = open.lines[0]!;
    await expect(save([])).rejects.toThrow(/already has confirmed receipts/);
    await save([{ ...plain, orderedQty: 12 }]);
    expect((await p.api.invoices.get.query({ id: invoice.id })).lines[0]!.balance).toMatchObject({ received: 10, pending: 2 });
    await expect(p.api.invoices.discard.mutate({ id: invoice.id })).rejects.toThrow(/batch is linked/);
  });

  it("stores every quantity in units and leaves an invoice printed in boxes for a person to work out", async () => {
    const p = await signUp();
    const id = await p.api.invoices.create.mutate({ fileId: null });
    const full = "Invoice No. BX-1\nDescription HSN Quantity Rate Amount\n1 B2PB-B1D 85365090 5 Boxes 450.00 2,250.00\n2 TCN4S-24R 85365090 7 Nos 10.00 70.00\nTotal";
    await p.api.invoices.applyReading.mutate({ id, replace: false, text: { full } });
    const draft = await p.api.invoices.get.query({ id });
    expect(draft.lines).toMatchObject([
      { productCode: "B2PB-B1D", orderedQty: null, unit: "units" },
      { productCode: "TCN4S-24R", orderedQty: 7, unit: "units" },
    ]);
    expect(draft.reading!.lines.map((l) => l.printed)).toEqual([{ quantity: 5, unit: "boxes" }, null]);
  });

  it("won't receive against a line the first version saved in boxes until it is restated in units", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "OLD-1");
    const { ObjectId } = await import("mongodb");
    await raw.collection("invoices").updateOne({ _id: new ObjectId(invoice.id) }, { $set: { "lines.0.unit": "boxes", "lines.0.orderedQty": 2 } });
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Dock", invoiceId: invoice.id });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: null });
    const send = () => p.api.receiving.confirm.mutate({ ...item(photoId, invoice.lines[0]!.id), acceptDuplicate: false });
    await expect(send()).rejects.toThrow(/saved in boxes/);
    await p.api.invoices.reopen.mutate({ id: invoice.id });
    const open = await p.api.invoices.get.query({ id: invoice.id });
    const lines = open.lines.map(({ id, productCode, description }) => ({ id, productCode, description, orderedQty: 20 }));
    await p.api.invoices.confirm.mutate({ id: open.id, version: open.version, supplier: open.supplier, invoiceNumber: open.invoiceNumber, invoiceDate: open.invoiceDate, lines });
    expect((await send()).receipt).toMatchObject({ total: 10, unit: "units" });
  });

  it("reads labels, marks an assumed quantity, and never overwrites a person's edit", async () => {
    const p = await signUp();
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Labels", invoiceId: null });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: (await p.upload(png(1))).body.id });
    const read = async () => (await p.api.receiving.batch.query({ id: batchId })).items[0]!;
    await p.api.receiving.applyReading.mutate({ photoId, text: "MODEL: B2PB-B1D", barcode: "8801234567890" });
    expect(await read()).toMatchObject({ productCode: "B2PB-B1D", barcode: "8801234567890", unitsPerBox: 1, perBoxSource: "assumed" });
    await p.api.receiving.applyReading.mutate({ photoId, text: "MODEL: B2PB-B1D\nQTY: 10 EA", barcode: "" });
    expect(await read()).toMatchObject({ unitsPerBox: 10, perBoxSource: "printed", total: 10 });
    await p.api.receiving.saveItem.mutate(item(photoId, null, { productCode: "TYPED-1" }));
    await p.api.receiving.applyReading.mutate({ photoId, text: "MODEL: OTHER-99", barcode: "" });
    expect(await read()).toMatchObject({ productCode: "TYPED-1", state: "edited" });
  });

  it("sets boxes from the labels counted in the photo, but never over a person's edit", async () => {
    const p = await signUp();
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Stack", invoiceId: null });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: (await p.upload(png(5))).body.id });
    const read = async () => (await p.api.receiving.batch.query({ id: batchId })).items[0]!;
    await p.api.receiving.applyReading.mutate({ photoId, text: "MODEL: SPC1-35-E\nQTY: 4 EA", barcode: "", boxesSeen: { count: 6, by: "labels", spots: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }], turns: 0 } });
    expect(await read()).toMatchObject({ boxes: 6, unitsPerBox: 4, total: 24, boxesSeen: { count: 6, by: "labels", spots: [{ x: 0.1 }] } });
    await p.api.receiving.applyReading.mutate({ photoId, text: "MODEL: SPC1-35-E", barcode: "" });
    expect(await read()).toMatchObject({ boxes: 6, total: 6, boxesSeen: null });
    await p.api.receiving.saveItem.mutate(item(photoId, null, { boxes: 9, total: 90 }));
    await p.api.receiving.applyReading.mutate({ photoId, text: "", barcode: "", boxesSeen: { count: 2, by: "text", spots: [], turns: 0 } });
    expect(await read()).toMatchObject({ boxes: 9, total: 90 });
    await expect(p.api.receiving.applyReading.mutate({ photoId, text: "", barcode: "", boxesSeen: { count: 1, by: "qr", spots: [], turns: 0 } })).rejects.toThrow();
  });

  it("flags an identical photo and only counts it again when told to", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "R-6");
    const lineId = invoice.lines[0]!.id;
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Dock", invoiceId: invoice.id });
    const add = async (seed: number) => p.api.receiving.addItem.mutate({ batchId, fileId: (await p.upload(png(seed))).body.id });
    const a = await add(2);
    const b = await add(2);
    const c = await add(3);
    const flags = async () => Object.fromEntries((await p.api.receiving.batch.query({ id: batchId })).items.map((i) => [i.id, i.duplicate]));
    expect(await flags()).toEqual({ [a]: { countedAlready: false }, [b]: { countedAlready: false }, [c]: null });
    await p.api.receiving.confirm.mutate({ ...item(a, lineId), acceptDuplicate: false });
    await expect(p.api.receiving.confirm.mutate({ ...item(b, lineId), acceptDuplicate: false })).rejects.toThrow(/already been counted/);
    await p.api.receiving.confirm.mutate({ ...item(b, lineId), acceptDuplicate: true });
    expect((await p.api.invoices.get.query({ id: invoice.id })).lines[0]!.balance.received).toBe(20);
  });

  it("keeps the sample label unlinked, unchanged and out of every balance", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "R-7");
    const batches = await p.api.receiving.batches.query({ invoiceId: null });
    expect(batches).toHaveLength(1);
    const sample = await p.api.receiving.batch.query({ id: batches[0]!.id });
    expect(sample).toMatchObject({ sample: true, invoice: null });
    expect(sample.items).toMatchObject([
      { productCode: "CSTC-E80LN", productName: "CURRENT TRANSFORMER (CT)", manufacturer: "Autonics", total: 10, unit: "EA", batchCode: "", barcode: "", invoiceLineId: null, receipt: null },
    ]);
    const photoId = sample.items[0]!.id;
    await expect(p.api.receiving.linkBatch.mutate({ batchId: sample.id, invoiceId: invoice.id })).rejects.toThrow(/stays unlinked/);
    await expect(p.api.receiving.confirm.mutate({ ...item(photoId, invoice.lines[0]!.id), acceptDuplicate: true })).rejects.toThrow(/built-in sample/);
    expect((await p.api.invoices.get.query({ id: invoice.id })).lines[0]!.balance.received).toBe(0);
  });

  it("adds the sample only once however often people sign in", async () => {
    const p = await signUp();
    const { email } = await p.api.auth.account.query();
    await Promise.all(Array.from({ length: 5 }, () => person().api.auth.login.mutate({ email, password: "a long password" })));
    expect(await p.api.receiving.batches.query({ invoiceId: null })).toHaveLength(1);
  });

  it("hides every record and file from other teams and signed-out visitors", async () => {
    const owner = await signUp();
    const stranger = await signUp();
    const invoice = await confirmedInvoice(owner, "PRIVATE-1");
    const batchId = await owner.api.receiving.createBatch.mutate({ name: "Private", invoiceId: invoice.id });
    const fileId = (await owner.upload(png(9))).body.id;
    const photoId = await owner.api.receiving.addItem.mutate({ batchId, fileId });
    const theirs = await stranger.api.receiving.createBatch.mutate({ name: "Theirs", invoiceId: null });

    await expect(stranger.api.invoices.get.query({ id: invoice.id })).rejects.toThrow(/another team/);
    await expect(stranger.api.invoices.reopen.mutate({ id: invoice.id })).rejects.toThrow(/another team/);
    await expect(stranger.api.invoices.create.mutate({ fileId })).rejects.toThrow(/wasn't found/);
    await expect(stranger.api.receiving.batch.query({ id: batchId })).rejects.toThrow(/another team/);
    await expect(stranger.api.receiving.linkBatch.mutate({ batchId: theirs, invoiceId: invoice.id })).rejects.toThrow(/another team/);
    await expect(stranger.api.receiving.addItem.mutate({ batchId: theirs, fileId })).rejects.toThrow(/wasn't found/);
    await expect(stranger.api.receiving.discardItem.mutate({ photoId })).rejects.toThrow(/another team/);
    await expect(stranger.api.receiving.void.mutate({ photoId, reason: "x" })).rejects.toThrow(/another team/);
    expect((await stranger.api.invoices.list.query({ search: "PRIVATE" })).invoices).toEqual([]);
    expect((await stranger.request(`${base}/api/files/${fileId}`)).status).toBe(404);
    expect((await fetch(`${base}/api/files/${fileId}`)).status).toBe(401);
    await expect(person().api.invoices.list.query({ search: "" })).rejects.toThrow(/Sign in/);

    const mine = await owner.request(`${base}/api/files/${fileId}`);
    expect(mine.status).toBe(200);
    expect(mine.headers.get("cache-control")).toContain("no-store");
    expect(new Uint8Array(await mine.arrayBuffer())).toEqual(png(9));
  });

  it("shares a workspace with teammates who use the invite code", async () => {
    const owner = await signUp();
    const invoice = await confirmedInvoice(owner, "TEAM-1");
    const { inviteCode } = await owner.api.auth.account.query();
    const mate = await signUp(inviteCode!);
    expect((await mate.api.invoices.get.query({ id: invoice.id })).invoiceNumber).toBe("TEAM-1");
    expect((await mate.api.auth.account.query()).inviteCode).toBeNull();
    await expect(mate.api.auth.replaceInviteCode.mutate()).rejects.toThrow(/Only the team owner/);
    await owner.api.auth.replaceInviteCode.mutate();
    await expect(signUp(inviteCode!)).rejects.toThrow(/doesn't match a team/);
  });

  it("searches by number, supplier and product code, and treats symbols as plain text", async () => {
    const p = await signUp();
    await confirmedInvoice(p, "AUTO/26-27/3316");
    await confirmedInvoice(p, "ZZ-9", [{ productCode: "TCN4S-24R", description: "", orderedQty: 1 }]);
    const find = async (search: string) => (await p.api.invoices.list.query({ search })).invoices.map((i) => i.invoiceNumber);
    expect(await find("26-27/33")).toEqual(["AUTO/26-27/3316"]);
    expect(await find("tcn4s")).toEqual(["ZZ-9"]);
    expect(await find("acme")).toHaveLength(2);
    expect(await find(".*")).toEqual([]);
    expect(await find("(")).toEqual([]);
  });

  it("rejects unsafe uploads, cross-site requests and repeated password guesses", async () => {
    const p = await signUp();
    expect((await p.upload(new TextEncoder().encode("<svg onload=alert(1)>"), "x.png")).status).toBe(400);
    expect((await p.upload(new Uint8Array(26 * 1024 * 1024))).status).toBe(413);
    const crossSite = await p.request(`${base}/api/trpc/auth.logout`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
    expect(crossSite.status).toBe(403);
    const { email } = await p.api.auth.account.query();
    for (let i = 0; i < 10; i++) await expect(person().api.auth.login.mutate({ email, password: "wrong" })).rejects.toThrow(/don't match/);
    await expect(person().api.auth.login.mutate({ email, password: "a long password" })).rejects.toThrow(/Wait 15 minutes/);
  });

  it("signs out for good and stores no usable secrets", async () => {
    const p = await signUp();
    const token = p.cookie().split("=")[1]!;
    expect(await raw.collection("sessions").findOne({ _id: token as never })).toBeNull();
    const { email } = await p.api.auth.account.query();
    expect((await raw.collection("users").findOne({ email }))!.passwordHash).toMatch(/^scrypt\$/);
    await p.api.auth.logout.mutate();
    const replay = await fetch(`${base}/api/trpc/invoices.list?input=${encodeURIComponent('{"search":""}')}`, { headers: { cookie: `stockroom_session=${token}` } });
    expect(replay.status).toBe(401);
  });
});

describe.skipIf(!mongo)("set up for a public address", () => {
  it("needs the setup code for a new team but not for a teammate, and keeps files in MongoDB", async () => {
    const app = createApp({ database, files: mongoFileStore(database.fileBucket), production: true, cookieSecure: false, signupCode: "open sesame 42" });
    app.use(handleErrors);
    const hosted = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const local = base;
    base = `http://127.0.0.1:${(hosted.address() as AddressInfo).port}`;
    try {
      const form = { name: "Owner", email: "hosted-owner@example.test", password: "a long password", teamName: "", inviteCode: "" };
      const owner = person();
      expect(await owner.api.auth.signup.query()).toEqual({ needsCode: true });
      await expect(owner.api.auth.register.mutate(form)).rejects.toThrow(/setup code isn't right/);
      await expect(owner.api.auth.register.mutate({ ...form, signupCode: "open sesame 43" })).rejects.toThrow(/setup code isn't right/);
      await owner.api.auth.register.mutate({ ...form, signupCode: "open sesame 42" });
      const { inviteCode } = await owner.api.auth.account.query();
      const mate = person();
      await mate.api.auth.register.mutate({ ...form, email: "hosted-mate@example.test", inviteCode: inviteCode! });

      // Larger than one GridFS chunk, so reassembly is covered too.
      const photo = new Uint8Array(700_000).map((_, i) => i % 251);
      photo.set(png(4));
      const { body } = await owner.upload(photo);
      const seen = await mate.request(`${base}/api/files/${body.id}`);
      expect(Buffer.from(await seen.arrayBuffer()).equals(Buffer.from(photo))).toBe(true);
      expect((await fetch(`${base}/api/files/${body.id}`)).status).toBe(401);
      expect(await raw.collection("fileContents.chunks").countDocuments()).toBeGreaterThan(1);
      for (let i = 0; i < 8; i++) await person().api.auth.register.mutate({ ...form, signupCode: "wrong" }).catch(() => {});
      await expect(person().api.auth.register.mutate({ ...form, signupCode: "open sesame 42" })).rejects.toThrow(/Wait 15 minutes/);
    } finally {
      base = local;
      hosted.close();
    }
  });
});

describe("with the database down", () => {
  it("answers clearly and gives away no connection details", async () => {
    const down = createDatabase("mongodb://user:hunter2@127.0.0.1:1/?serverSelectionTimeoutMS=200", "x");
    const app = createApp({ database: down, files: localFileStore(tmpdir()), production: true, cookieSecure: false });
    app.use(handleErrors);
    const s = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    expect((await fetch(`${url}/api/health`)).status).toBe(503);
    const body = await (await fetch(`${url}/api/trpc/auth.me`)).text();
    expect(body).toContain("Can't reach the database");
    expect(body).not.toMatch(/hunter2|127\.0\.0\.1|stack/);
    s.close();
    await down.close();
  });
});
