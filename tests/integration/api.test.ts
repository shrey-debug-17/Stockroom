import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { PDFDocument, StandardFonts } from "pdf-lib";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createClient } from "../../client/src/rpc";
import { startPython, type PythonServer } from "../python";

const mongo = inject("mongo");
let base = "";
let server: PythonServer;
let storage: string;
let KEEP_CORRECTED_PHOTOS = true;
let raw: Db;
let rawClient: MongoClient;

beforeAll(async () => {
  if (!mongo) return;
  storage = await mkdtemp(path.join(tmpdir(), "stockroom-"));
  // The Python server, on its own port, with Google's favicon service replaced by fake logos.
  server = await startPython({ mongo: mongo.uri, db: mongo.db, storage, trustProxy: 1 });
  base = server.url;
  KEEP_CORRECTED_PHOTOS = ((await (await fetch(`${base}/__test/settings`)).json()) as { keepCorrectedPhotos: boolean }).keepCorrectedPhotos;
  rawClient = await MongoClient.connect(mongo.uri);
  raw = rawClient.db(mongo.db);
}, 60_000);

afterAll(async () => {
  if (!mongo) return;
  await server.stop();
  await rawClient.close();
  await rm(storage, { recursive: true, force: true });
});

/** Test-only calls into the Python server (backend/testing.py). */
const removeOldPhotos = async () => ((await (await fetch(`${base}/__test/remove-old-photos`, { method: "POST" })).json()) as { removed: number }).removed;
const rebuildStock = async (teamId: ObjectId) => fetch(`${base}/__test/rebuild-stock`, { method: "POST", body: JSON.stringify({ teamId: teamId.toHexString() }) });
const stored = async (key: string) => (await fetch(`${base}/__test/stored`, { method: "POST", body: JSON.stringify({ key }) })).status === 200;

/** A browser stand-in: keeps its own cookie and talks to the API over HTTP. */
let nextAddress = 1;
/** Each person browses from their own address, as real devices do behind a proxy. */
function person(address = `198.51.100.${nextAddress++ % 250}`) {
  let cookie = "";
  const request = async (url: string, init: RequestInit = {}) => {
    const response = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), cookie, "x-forwarded-for": address } });
    const set = response.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return response;
  };
  const api = createClient(base, (url, init) => request(url, init));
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

/** Packs a challan exactly as the register says, in one box, and confirms its dispatch. */
async function dispatchChallan(p: Person, challanId: string) {
  const challan = await p.api.challans.get.query({ id: challanId });
  const fileId = (await p.upload(png(700 + challan.lines.length))).body.id;
  const photoId = await p.api.dispatch.addPhoto.mutate({ challanId, fileId });
  const boxId = await p.api.dispatch.addBox.mutate({ challanId, photoId });
  for (const l of challan.lines) await p.api.dispatch.addItem.mutate({ challanId, photoId, boxId, key: l.key, qty: l.qty! });
  await p.api.dispatch.confirm.mutate({ challanId });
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

  it("counts a receipt once, only on its own product, even when confirmed many times at once", async () => {
    const p = await signUp();
    const line = { productCode: "B2PB-B1D", description: "", orderedQty: 20 };
    const invoice = await confirmedInvoice(p, "R-1", [line, { ...line, productCode: "TCN4S-24R" }]);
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

  it("adds confirmed receipts to stock once, as one product per code, and takes undone ones out", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "STK-1", [{ productCode: "E2B 2076A", description: "E2B-S08KN04-WP-C1 2M OMI", orderedQty: 30 }]);
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Sensors", invoiceId: invoice.id });
    const first = await p.api.receiving.addItem.mutate({ batchId, fileId: null });
    const sensor = { productCode: "E2B-S08KN04-WP-C1", productName: "PROXIMITY SENSOR", unitsPerBox: 1 };
    const input = { ...item(first, invoice.lines[0]!.id, { ...sensor, boxes: 10, total: 10 }), acceptDuplicate: false };
    // Tapped many times at once: one receipt, so stock goes up once.
    await Promise.all(Array.from({ length: 6 }, () => p.api.receiving.confirm.mutate(input)));

    // The same model from another supplier, typed with look-alike characters, is the same product.
    const id = await p.api.invoices.create.mutate({ fileId: null });
    const lines = [{ productCode: "E2B-SOBKNO4-WP-C1", description: "", orderedQty: 5 }];
    await p.api.invoices.confirm.mutate({ id, version: 1, supplier: "Omron Automation Pvt. Ltd.", invoiceNumber: "OM-77", invoiceDate: "2026-12-18", lines });
    const omron = await p.api.invoices.get.query({ id });
    const batch2 = await p.api.receiving.createBatch.mutate({ name: "Sensors 2", invoiceId: id });
    const other = await p.api.receiving.addItem.mutate({ batchId: batch2, fileId: null });
    await p.api.receiving.confirm.mutate({ ...item(other, omron.lines[0]!.id, { ...sensor, productCode: "E2B-SOBKNO4-WP-C1", boxes: 5, total: 5 }), acceptDuplicate: false });

    const list = await p.api.stock.list.query();
    expect(list.products).toHaveLength(1);
    expect(list.products[0]).toMatchObject({ code: "E2B-S08KN04-WP-C1", name: "PROXIMITY SENSOR", onHand: 15, available: 15, otherSuppliers: 1 });
    expect(list.units).toBe(15);
    const key = list.products[0]!.key;
    const detail = await p.api.stock.product.query({ key });
    // Known by the seller's code on the invoice too, for matching challans later.
    expect(detail.codes).toEqual(expect.arrayContaining(["E282076A", "E28508KN04WPC1"]));
    expect(detail.moves.map((m) => m.qty).sort()).toEqual([10, 5].sort());

    await p.api.receiving.void.mutate({ photoId: first, reason: "Wrong delivery" });
    await p.api.receiving.void.mutate({ photoId: first, reason: "Wrong delivery" });
    const after = await p.api.stock.product.query({ key });
    expect(after.onHand).toBe(5);
    expect(after.moves[0]).toMatchObject({ kind: "receipt_voided", qty: -10, reason: "Wrong delivery" });
    expect(after.moves).toHaveLength(3);
    expect(await p.api.stock.check.query()).toMatchObject({ ok: true, problems: [], receipts: 1 });
  });

  it("merges a misread code into the invoice's product, and rebuilds stock to the same result", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "MERGE-1", [{ productCode: "B2PB-B1D", description: "B2PB-B1D PUSH BUTTON", orderedQty: 20 }]);
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Dock", invoiceId: invoice.id });
    for (const [code, name, total] of [["B2PB-B1D", "PUSH BUTTON", 10], ["B2PB-B1DD", "NOT FOR RETAIL SALE", 6]] as const) {
      const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: null });
      await p.api.receiving.confirm.mutate({ ...item(photoId, invoice.lines[0]!.id, { productCode: code, productName: name, boxes: total, total }), acceptDuplicate: false });
    }
    const before = await p.api.stock.list.query();
    expect(before.products.map((x) => [x.code, x.name, x.onHand])).toEqual([["B2PB-B1D", "PUSH BUTTON", 16]]);

    const { teamId } = (await raw.collection("receipts").findOne({ batchId: new ObjectId(batchId) }))!;
    await rebuildStock(teamId);
    expect((await p.api.stock.list.query()).products.map((x) => [x.code, x.name, x.onHand])).toEqual([["B2PB-B1D", "PUSH BUTTON", 16]]);
    expect(await p.api.stock.check.query()).toMatchObject({ ok: true });
    expect((await raw.collection("teams").findOne({ _id: teamId }))!.stockVersion).toBe(3);
  });

  it("refuses to undo a receipt whose units are no longer free, and changes nothing", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "STK-3");
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Dock", invoiceId: invoice.id });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: null });
    await p.api.receiving.confirm.mutate({ ...item(photoId, invoice.lines[0]!.id), acceptDuplicate: false });
    const { key } = (await p.api.stock.list.query()).products[0]!;
    // Stands in for a challan holding 4 of the 10 units.
    await raw.collection("products").updateOne({ key, onHand: 10 }, { $set: { reserved: 4 } });
    await expect(p.api.receiving.void.mutate({ photoId, reason: "Recount" })).rejects.toThrow(/only 6 of them are still free/);
    const batch = await p.api.receiving.batch.query({ id: batchId });
    expect(batch.items[0]!.receipt).not.toBeNull();
    expect((await p.api.stock.product.query({ key })).moves).toHaveLength(1);
    await raw.collection("products").updateOne({ key, onHand: 10 }, { $set: { reserved: 0 } });
  });

  it("adds receipts confirmed before stock was kept, once however often it runs", async () => {
    const owner = await signUp();
    const invoice = await confirmedInvoice(owner, "OLD-1", [
      { productCode: "B2PB-B1D", description: "", orderedQty: 20 },
      { productCode: "TCN4S-24R", description: "", orderedQty: 20 },
    ]);
    const batchId = await owner.api.receiving.createBatch.mutate({ name: "Before stock", invoiceId: invoice.id });
    const kept = await owner.api.receiving.addItem.mutate({ batchId, fileId: null });
    const undone = await owner.api.receiving.addItem.mutate({ batchId, fileId: null });
    await owner.api.receiving.confirm.mutate({ ...item(kept, invoice.lines[0]!.id, { boxes: 2, total: 20 }), acceptDuplicate: false });
    await owner.api.receiving.confirm.mutate({ ...item(undone, invoice.lines[1]!.id, { productCode: "TCN4S-24R" }), acceptDuplicate: false });
    await owner.api.receiving.void.mutate({ photoId: undone, reason: "Sent back" });
    // Forget all stock, as it was before this version.
    const { teamId } = (await raw.collection("receipts").findOne({ photoId: new ObjectId(kept) }))!;
    for (const name of ["stockMoves", "products", "stock"]) await raw.collection(name).deleteMany({ teamId });
    expect(await owner.api.stock.check.query()).toMatchObject({ ok: false, unsynced: 1, problems: ["1 confirmed receipt isn't in stock yet."] });

    const member = await signUp((await owner.api.auth.account.query()).inviteCode!);
    await expect(member.api.stock.fix.mutate()).rejects.toThrow(/Only the team owner/);

    expect(await owner.api.stock.fix.mutate()).toEqual({ added: 1, removed: 0 });
    expect(await owner.api.stock.fix.mutate()).toEqual({ added: 0, removed: 0 });
    const list = await owner.api.stock.list.query();
    expect(list.products.map((p) => [p.code, p.onHand])).toEqual([["B2PB-B1D", 20]]);
    const detail = await owner.api.stock.product.query({ key: list.products[0]!.key });
    expect(detail.moves).toMatchObject([{ kind: "received", qty: 20, backfilled: true }]);
    expect(await owner.api.stock.check.query()).toMatchObject({ ok: true });

    // A wrong total is caught.
    await raw.collection("products").updateOne({ teamId }, { $inc: { onHand: 1 } });
    expect((await owner.api.stock.check.query()).problems).toEqual(["B2PB-B1D shows 21 units, but its history adds up to 20."]);
    await raw.collection("products").updateOne({ teamId }, { $inc: { onHand: -1 } });
  });

  it("takes dispatched challans out of stock once, and follows changes to the register", async () => {
    const owner = await signUp();
    const invoice = await confirmedInvoice(owner, "CH-STOCK");
    const batchId = await owner.api.receiving.createBatch.mutate({ name: "Dock", invoiceId: invoice.id });
    const photoId = await owner.api.receiving.addItem.mutate({ batchId, fileId: null });
    await owner.api.receiving.confirm.mutate({ ...item(photoId, invoice.lines[0]!.id), acceptDuplicate: false });
    const { key } = (await owner.api.stock.list.query()).products[0]!;
    const onHand = async () => (await owner.api.stock.product.query({ key })).onHand;
    expect(await onHand()).toBe(10);

    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10).split("-").reverse().join("-");
    const sheet = (rows: string[]) => ["DATE,CHALLAN NO,COMPANY NAME,MODAL NO,LOT NO / S/N.: ,QTY,STATUS,SALES TEAM NAME", ...rows].join("\n");
    const upload = async (who: Person, body: string | Buffer, name = "register.csv") => {
      const response = await who.request(`${base}/api/challans/register`, { method: "POST", body: body as BodyInit, headers: { "x-file-name": name } });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> & { message?: string } };
    };
    const register = [
      `${today},CH-1,ACME CONTROLS,B2PB-B1D,S1 / S2 / S3,3,FOR TRIAL,RAVI`,
      `${today},CH-1,ACME CONTROLS,NEVER-RECEIVED-9,,1,FOR TRIAL,RAVI`,
      "05-01-2026,CH-0,OLD CUSTOMER,B2PB-B1D,,2,FOR TRIAL,RAVI",
    ];
    // Finance can upload it; two uploads at the same moment still take the units out once.
    const member = await signUp((await owner.api.auth.account.query()).inviteCode!);
    const [a, b] = await Promise.all([upload(member, sheet(register)), upload(owner, sheet(register))]);
    expect([a.status, b.status]).toEqual([200, 200]);
    // Still on the shelf until the store dispatches it.
    expect(await onHand()).toBe(10);
    let { challans } = await owner.api.challans.list.query();
    expect(challans.map((c) => [c.number, c.dispatch])).toEqual([["CH-1", "waiting"], ["CH-0", "waiting"]]);
    expect((await owner.api.challans.get.query({ id: challans[0]!.id })).lines.map((l) => l.stock)).toEqual(["awaiting-dispatch", "not-received"]);
    await dispatchChallan(member, challans[0]!.id);
    expect(await onHand()).toBe(7);
    ({ challans } = await owner.api.challans.list.query());
    expect(challans.map((c) => [c.number, c.trial.out, c.units, c.dispatch])).toEqual([["CH-1", 4, 4, "dispatched"], ["CH-0", 0, 2, "waiting"]]);
    const ch1 = await owner.api.challans.get.query({ id: challans[0]!.id });
    expect(ch1.lines.map((l) => [l.model, l.stock])).toEqual([["B2PB-B1D", "on-trial"], ["NEVER-RECEIVED-9", "not-received"]]);
    // An old challan whose goods left long ago isn't packed: the owner marks it as already sent.
    // It went before Stockroom recorded this product, so nothing is taken out for it.
    const ch0 = challans[1]!.id;
    expect((await owner.api.challans.get.query({ id: ch0 })).lines[0]!.stock).toBe("awaiting-dispatch");
    await expect(member.api.dispatch.markSent.mutate({ challanIds: [ch0] })).rejects.toThrow(/Only the team owner/);
    expect(await owner.api.dispatch.markSent.mutate({ challanIds: [ch0, challans[0]!.id] })).toBe(1);
    expect((await owner.api.challans.get.query({ id: ch0 })).lines[0]!.stock).toBe("before-stock");
    expect(await owner.api.dispatch.get.query({ challanId: ch0 })).toMatchObject({ state: "register", markedSent: { name: expect.any(String) } });
    expect(await onHand()).toBe(7);
    const history = await owner.api.stock.product.query({ key });
    expect(history.moves[0]).toMatchObject({ kind: "trial_out", qty: -3, party: "ACME CONTROLS", challan: { number: "CH-1" } });

    // The same register again changes nothing.
    expect(await upload(owner, sheet(register))).toMatchObject({ status: 200, body: { added: 0, changed: 0, unchanged: 2 } });
    expect(await onHand()).toBe(7);

    // Finance changes the quantity after the goods left: what was packed is what left, so stock
    // stays, and the difference is shown.
    register[0] = register[0]!.replace(",3,", ",5,");
    expect(await upload(owner, sheet(register))).toMatchObject({ body: { changed: 1 } });
    expect(await onHand()).toBe(7);
    expect((await owner.api.challans.list.query()).challans[0]).toMatchObject({ number: "CH-1", changed: true, trial: { out: 4 } });
    expect((await owner.api.challans.get.query({ id: challans[0]!.id })).changes).toEqual(["B2PB-B1D: the register now says 5, but 3 went out."]);

    // The same when the register's quantity becomes unclear, or a product is taken off or added.
    register[1] = `${today},CH-1,ACME CONTROLS,ADDED-LATER-7,,,FOR TRIAL,RAVI`;
    await upload(owner, sheet(register));
    expect(await onHand()).toBe(7);
    const changed = await owner.api.challans.get.query({ id: challans[0]!.id });
    expect(changed.changes).toEqual([
      "B2PB-B1D: the register's quantity isn't clear any more. 3 went out.",
      "ADDED-LATER-7: the register's quantity isn't clear any more. 0 went out.",
      "NEVER-RECEIVED-9: 1 went out, but it isn't on the register's challan any more.",
    ]);
    expect(changed.lines.map((l) => [l.model, l.stock, l.sent])).toEqual([["B2PB-B1D", "on-trial", 3], ["ADDED-LATER-7", "not-received", 0], ["NEVER-RECEIVED-9", "not-received", 1]]);
    // To follow the register, the owner undoes the dispatch, and it is packed again as it now says.
    register.splice(0, 2, `${today},CH-1,ACME CONTROLS,B2PB-B1D,S1 / S2 / S3,4,FOR TRIAL,RAVI`);
    await upload(owner, sheet(register));
    await owner.api.dispatch.undo.mutate({ challanId: challans[0]!.id });
    expect(await onHand()).toBe(10);
    const again = await owner.api.dispatch.get.query({ challanId: challans[0]!.id });
    expect(again.problems).toEqual(["B2PB-B1D: 3 of 4 packed. 1 more to pack.", "NEVER-RECEIVED-9: 1 packed, but it isn't on this challan any more. Take it out of its box."]);
    const [photo] = again.photos;
    const place = { challanId: challans[0]!.id, photoId: photo!.id, boxId: photo!.boxes[0]!.id };
    await owner.api.dispatch.addItem.mutate({ ...place, key: again.products[0]!.key, qty: 1 });
    await expect(owner.api.dispatch.confirm.mutate({ challanId: place.challanId })).rejects.toThrow(/isn't on this challan any more/);
    await owner.api.dispatch.removeItem.mutate({ ...place, key: photo!.boxes[0]!.items[1]!.key });
    await owner.api.dispatch.confirm.mutate({ challanId: place.challanId });
    expect(await onHand()).toBe(6);
    expect((await owner.api.challans.list.query()).challans[0]).toMatchObject({ number: "CH-1", changed: false, trial: { out: 4 } });
    expect(await owner.api.stock.check.query()).toMatchObject({ ok: true });

    // An .xlsx with the quantity merged over two serial rows counts it once.
    const book = new ExcelJS.Workbook();
    const ws = book.addWorksheet("Sheet1");
    ws.addRow(["DATE", "CHALLAN NO", "COMPANY NAME", "MODAL NO", "LOT NO / S/N.: ", "QTY", "STATUS", "SALES TEAM NAME"]);
    ws.addRow([new Date(`${today.split("-").reverse().join("-")}T00:00:00Z`), "CH-2", "BETA PANELS", "B2PB-B1D", "S9", 2, "FOR TRIAL", "ASHA"]);
    ws.addRow([null, null, null, "B2PB-B1D", "S10", null, "FOR TRIAL", "ASHA"]);
    ws.mergeCells("F2:F3");
    ws.mergeCells("A2:A3");
    ws.mergeCells("B2:B3");
    ws.mergeCells("C2:C3");
    expect(await upload(owner, Buffer.from(await book.xlsx.writeBuffer()), "register.xlsx")).toMatchObject({ status: 200, body: { added: 1 } });
    expect(await onHand()).toBe(6);
    await dispatchChallan(owner, (await owner.api.challans.list.query()).challans.find((c) => c.number === "CH-2")!.id);
    expect(await onHand()).toBe(4);
    expect(await owner.api.stock.check.query()).toMatchObject({ ok: true });

    // Out for trial: still in stock until the store packs it, then out with the customer.
    const trial = [...register, `${today},CH-3,GAMMA LTD,B2PB-B1D,,2,FOR TRAIL (WILL GET BACK),ASHA`];
    expect(await upload(owner, sheet(trial))).toMatchObject({ body: { added: 1, sorted: { trial: 3, ask: 0 } } });
    expect(await onHand()).toBe(4);
    const ch3 = (await owner.api.challans.list.query()).challans.find((c) => c.number === "CH-3")!;
    expect(ch3).toMatchObject({ kind: "trial", dispatch: "waiting", trial: { state: "to-pack", out: 0 } });
    await dispatchChallan(owner, ch3.id);
    expect(await onHand()).toBe(2);
    const onTrial = await owner.api.stock.product.query({ key });
    expect(onTrial.trials).toMatchObject([{ number: "CH-0", qty: 2 }, { number: "CH-1", qty: 4 }, { number: "CH-2", qty: 2 }, { number: "CH-3", company: "GAMMA LTD", qty: 2 }]);
    expect((await owner.api.stock.list.query()).products[0]).toMatchObject({ onHand: 2, onTrial: 10 });
    // Who has what on trial, and for how long.
    const trials = await owner.api.challans.trials.query({ show: "open", search: "gamma" });
    expect(trials).toMatchObject({ out: 10, toBill: 0, customers: 4, counts: { open: 4 } });
    expect(trials.trials).toMatchObject([{ number: "CH-3", daysOut: 0, dispatch: "dispatched", trial: { state: "out" }, lines: [{ model: "B2PB-B1D", out: 2 }] }]);
    // Billed: the goods left with the trial, so nothing is taken out again.
    trial[trial.length - 1] = `${today},CH-3,GAMMA LTD,B2PB-B1D,,2,BILL DONE (20-12-26),ASHA`;
    expect(await upload(owner, sheet(trial))).toMatchObject({ body: { changed: 1 } });
    expect(await onHand()).toBe(2);
    expect((await owner.api.challans.get.query({ id: ch3.id })).trial).toMatchObject({ state: "bill", toBill: 2, out: 2 });
    expect(await owner.api.stock.check.query()).toMatchObject({ ok: true });

    // Sent for trial and then returned: the goods are back in stock, once.
    const back = [...trial, `${today},CH-4,DELTA,B2PB-B1D,,1,FOR TRIAL,ASHA`, `${today},CH-5,OMEGA,B2PB-B1D,,1,FOR TRIAL,ASHA`];
    await upload(owner, sheet(back));
    const idOf = async (number: string) => (await owner.api.challans.list.query()).challans.find((c) => c.number === number)!.id;
    await dispatchChallan(owner, await idOf("CH-4"));
    expect(await onHand()).toBe(1);
    back[back.length - 2] = `${today},CH-4,DELTA,B2PB-B1D,,1,MATERIAL RETURNED,ASHA`;
    for (let i = 0; i < 2; i++) await upload(owner, sheet(back));
    expect(await onHand()).toBe(2);
    expect(await owner.api.challans.get.query({ id: await idOf("CH-4") })).toMatchObject({ trial: { state: "returned", back: 1 }, lines: [{ stock: "came-back" }] });
    await dispatchChallan(owner, await idOf("CH-5"));
    expect(await onHand()).toBe(1);

    // A remark that isn't plain waits for a person, and moves nothing until then.
    const odd = [...back, `${today},CH-7,DELTA,B2PB-B1D,,1,BOM DONE (USE IN PANEL),ASHA`];
    expect(await upload(owner, sheet(odd))).toMatchObject({ body: { toChoose: 1, sorted: { ask: 1 } } });
    const [group] = (await owner.api.challans.toChoose.query()).groups;
    expect(group).toMatchObject({ remark: "BOM DONE (USE IN PANEL)", hint: "other", goods: "left", challans: [{ number: "CH-7" }] });
    expect(await onHand()).toBe(1);
    expect(await member.api.challans.choose.mutate({ ids: [group!.challans[0]!.id], remark: group!.remark, kind: "other", goods: "stay", note: "Used in our own panel later" })).toBe(1);
    expect(await onHand()).toBe(1);
    expect((await owner.api.challans.toChoose.query()).challans).toBe(0);

    // A date corrected in the register comes in as a new challan. The upload says so, and the owner removes the old one.
    const earlier = new Date(Date.now() - 9 * 86_400_000).toISOString().slice(0, 10);
    const typed = earlier.split("-").reverse().join("-");
    const wrongDate = [...back, `${typed},CH-6,SIGMA,B2PB-B1D,,1,FOR TRIAL,ASHA`];
    await upload(owner, sheet(wrongDate));
    wrongDate[wrongDate.length - 1] = `${today},CH-6,SIGMA,B2PB-B1D,,1,FOR TRIAL,ASHA`;
    expect((await upload(owner, sheet(wrongDate))).body.problems).toEqual([expect.stringContaining(`Challan CH-6 is new with the date ${today}, and one dated ${typed} is still in Stockroom.`)]);
    const old6 = (await owner.api.challans.list.query()).challans.find((c) => c.number === "CH-6" && c.date === earlier)!.id;
    await expect(member.api.challans.remove.mutate({ id: old6 })).rejects.toThrow(/Only the team owner/);
    await owner.api.challans.remove.mutate({ id: old6 });
    expect((await owner.api.challans.list.query()).challans.filter((c) => c.number === "CH-6")).toHaveLength(1);
    await expect(owner.api.challans.remove.mutate({ id: await idOf("CH-5") })).rejects.toThrow(/Undo the dispatch first/);
    // One marked as already sent took its units out; removing it puts them back, and history keeps its number.
    await owner.api.dispatch.markSent.mutate({ challanIds: [await idOf("CH-6")] });
    expect(await onHand()).toBe(0);
    await owner.api.dispatch.undo.mutate({ challanId: await idOf("CH-6") });
    expect(await onHand()).toBe(1);
    await owner.api.dispatch.markSent.mutate({ challanIds: [await idOf("CH-6")] });
    await owner.api.challans.remove.mutate({ id: await idOf("CH-6") });
    expect(await onHand()).toBe(1);
    expect((await owner.api.stock.product.query({ key })).moves[0]).toMatchObject({ kind: "challan_removed", qty: 1, challan: { id: "", number: "CH-6" } });
    expect(await owner.api.stock.check.query()).toMatchObject({ ok: true });

    const old = await upload(owner, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), "register.xls");
    expect(old).toMatchObject({ status: 400, body: { message: expect.stringMatching(/old .xls file/) } });
    const empty = await upload(owner, "Name,Amount\nA,1");
    expect(empty).toMatchObject({ status: 400, body: { message: expect.stringMatching(/No heading row/) } });
  });

  it("dispatches a challan only when the boxes packed match it, then takes it out of stock", async () => {
    const owner = await signUp();
    const invoice = await confirmedInvoice(owner, "DISPATCH-1", [
      { productCode: "B2PB-B1D", description: "PUSH BUTTON", orderedQty: 20 },
      { productCode: "TCN4S-24R", description: "TEMPERATURE CONTROLLER", orderedQty: 6 },
    ]);
    const batchId = await owner.api.receiving.createBatch.mutate({ name: "Dock", invoiceId: invoice.id });
    for (const [line, code, total] of [[invoice.lines[0]!, "B2PB-B1D", 20], [invoice.lines[1]!, "TCN4S-24R", 6]] as const) {
      const photoId = await owner.api.receiving.addItem.mutate({ batchId, fileId: null });
      await owner.api.receiving.confirm.mutate({ ...item(photoId, line.id, { productCode: code, unitsPerBox: 1, boxes: total, total }), acceptDuplicate: false });
    }
    const onHand = async () => Object.fromEntries((await owner.api.stock.list.query()).products.map((p) => [p.code, p.onHand]));
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10).split("-").reverse().join("-");
    const csv = ["DATE,CHALLAN NO,COMPANY NAME,MODAL NO,LOT NO / S/N.: ,QTY,STATUS,SALES TEAM NAME", `${today},D-1,ACME,B2PB-B1D,,5,FOR TRIAL,RAVI`, `${today},D-1,ACME,TCN4S-24R,,2,FOR TRIAL,RAVI`].join("\n");
    expect((await owner.request(`${base}/api/challans/register`, { method: "POST", body: csv, headers: { "x-file-name": "r.csv" } })).status).toBe(200);
    const challanId = (await owner.api.challans.list.query()).challans[0]!.id;
    const [button, controller] = (await owner.api.challans.get.query({ id: challanId })).lines;

    const start = await owner.api.dispatch.get.query({ challanId });
    expect(start).toMatchObject({ state: "waiting", ready: false, problems: ["Photograph the products going out."], photos: [] });
    expect(start.products.map((p) => [p.model, p.required, p.packed])).toEqual([["B2PB-B1D", 5, 0], ["TCN4S-24R", 2, 0]]);
    await expect(owner.api.dispatch.confirm.mutate({ challanId })).rejects.toThrow(/Photograph the products/);

    // Photo, then boxes, then products and quantities in each box. A second worker adds to the same dispatch.
    const mate = await signUp((await owner.api.auth.account.query()).inviteCode!);
    const photoId = await owner.api.dispatch.addPhoto.mutate({ challanId, fileId: (await owner.upload(png(801))).body.id });
    const box1 = await owner.api.dispatch.addBox.mutate({ challanId, photoId });
    const box2 = await mate.api.dispatch.addBox.mutate({ challanId, photoId });
    await owner.api.dispatch.addItem.mutate({ challanId, photoId, boxId: box1, key: button!.key, qty: 3 });
    await mate.api.dispatch.addItem.mutate({ challanId, photoId, boxId: box2, key: controller!.key, qty: 2 });
    expect((await owner.api.challans.list.query()).challans[0]!.dispatch).toBe("packing");
    let d = await owner.api.dispatch.get.query({ challanId });
    expect(d.problems).toEqual(["B2PB-B1D: 3 of 5 packed. 2 more to pack."]);
    await expect(owner.api.dispatch.confirm.mutate({ challanId })).rejects.toThrow(/3 of 5 packed/);

    // Too many is blocked too; adding the same product to a box again adds to it.
    await owner.api.dispatch.addItem.mutate({ challanId, photoId, boxId: box1, key: button!.key, qty: 3 });
    expect((await owner.api.dispatch.get.query({ challanId })).problems).toEqual(["B2PB-B1D: 1 more than the challan. Take 1 out."]);
    await owner.api.dispatch.removeItem.mutate({ challanId, photoId, boxId: box1, key: button!.key });
    await owner.api.dispatch.addItem.mutate({ challanId, photoId, boxId: box1, key: button!.key, qty: 5 });

    // An empty box, a product not on the challan and a second photo without boxes are caught.
    const empty = await owner.api.dispatch.addBox.mutate({ challanId, photoId });
    await expect(owner.api.dispatch.addItem.mutate({ challanId, photoId, boxId: empty, key: "NOTONCHALLAN", qty: 1 })).rejects.toThrow(/Only products on this challan/);
    const second = await owner.api.dispatch.addPhoto.mutate({ challanId, fileId: (await owner.upload(png(802))).body.id });
    expect((await owner.api.dispatch.get.query({ challanId })).problems).toEqual(["Box 3 in photo 1 is empty. Add its products, or remove the box.", "Photo 2 has no boxes. Add its boxes, or remove the photo."]);
    await owner.api.dispatch.removeBox.mutate({ challanId, photoId, boxId: empty });
    await owner.api.dispatch.removePhoto.mutate({ challanId, photoId: second });
    expect(await onHand()).toEqual({ "B2PB-B1D": 20, "TCN4S-24R": 6 });

    d = await owner.api.dispatch.get.query({ challanId });
    expect(d).toMatchObject({ ready: true, problems: [] });
    expect(d.photos[0]!.boxes.map((b) => b.items.map((i) => [i.model, i.qty]))).toEqual([[["B2PB-B1D", 5]], [["TCN4S-24R", 2]]]);
    expect((await owner.request(`${base}/api/dispatch/${challanId}/slip.pdf`)).status).toBe(404);
    await mate.api.dispatch.confirm.mutate({ challanId });
    expect(await onHand()).toEqual({ "B2PB-B1D": 15, "TCN4S-24R": 4 });
    // The packing slip to send with the goods.
    const slip = await owner.request(`${base}/api/dispatch/${challanId}/slip.pdf`);
    expect(slip.status).toBe(200);
    expect(slip.headers.get("content-disposition")).toContain("Packing slip D-1.pdf");
    const slipDoc = await PDFDocument.load(new Uint8Array(await slip.arrayBuffer()));
    expect(slipDoc.getTitle()).toBe("Packing slip: Challan D-1");
    expect((await fetch(`${base}/api/dispatch/${challanId}/slip.pdf`)).status).toBe(401);
    expect((await (await signUp()).request(`${base}/api/dispatch/${challanId}/slip.pdf`)).status).toBe(404);
    d = await owner.api.dispatch.get.query({ challanId });
    expect(d).toMatchObject({ state: "dispatched", ready: false, confirmed: { name: expect.any(String) } });
    expect((await owner.api.challans.get.query({ id: challanId })).lines.map((l) => l.stock)).toEqual(["on-trial", "on-trial"]);
    await expect(owner.api.dispatch.confirm.mutate({ challanId })).rejects.toThrow(/already dispatched/);
    await expect(owner.api.dispatch.addBox.mutate({ challanId, photoId })).rejects.toThrow(/already dispatched/);
    expect(await owner.api.stock.check.query()).toMatchObject({ ok: true });

    // Undo: owner only. Goods come back, the packing stays to fix, and it can be confirmed again.
    await expect(mate.api.dispatch.undo.mutate({ challanId })).rejects.toThrow(/Only the team owner/);
    await owner.api.dispatch.undo.mutate({ challanId });
    expect(await onHand()).toEqual({ "B2PB-B1D": 20, "TCN4S-24R": 6 });
    d = await owner.api.dispatch.get.query({ challanId });
    expect(d).toMatchObject({ state: "packing", ready: true, confirmed: null, undone: [{ confirmed: { name: expect.any(String) }, by: { name: expect.any(String) } }] });
    expect(d.photos[0]!.boxes).toHaveLength(2);
    expect((await owner.api.challans.get.query({ id: challanId })).lines.map((l) => l.stock)).toEqual(["awaiting-dispatch", "awaiting-dispatch"]);
    const buttonKey = (await owner.api.stock.list.query()).products.find((p) => p.code === "B2PB-B1D")!.key;
    expect((await owner.api.stock.product.query({ key: buttonKey })).moves[0]).toMatchObject({ kind: "dispatch_undone", qty: 5 });
    await expect(owner.api.dispatch.undo.mutate({ challanId })).rejects.toThrow(/nothing to undo/);
    await owner.api.dispatch.addItem.mutate({ challanId, photoId, boxId: box2, key: controller!.key, qty: 1 });
    await expect(owner.api.dispatch.confirm.mutate({ challanId })).rejects.toThrow(/1 more than the challan/);
    await owner.api.dispatch.removeItem.mutate({ challanId, photoId, boxId: box2, key: controller!.key });
    await owner.api.dispatch.addItem.mutate({ challanId, photoId, boxId: box2, key: controller!.key, qty: 2 });
    await owner.api.dispatch.confirm.mutate({ challanId });
    expect(await onHand()).toEqual({ "B2PB-B1D": 15, "TCN4S-24R": 4 });
    expect(await owner.api.stock.check.query()).toMatchObject({ ok: true });

    // Rebuilding stock from the records gives the same result.
    const { teamId } = (await raw.collection("challans").findOne({ _id: new ObjectId(challanId) }))!;
    await rebuildStock(teamId);
    expect(await onHand()).toEqual({ "B2PB-B1D": 15, "TCN4S-24R": 4 });

    // Another team can't see or pack it.
    const stranger = await signUp();
    await expect(stranger.api.dispatch.get.query({ challanId })).rejects.toThrow(/isn't in Stockroom/);
  });

  it("leaves challans uploaded before dispatch existed as they were", async () => {
    const owner = await signUp();
    await confirmedInvoice(owner, "LEGACY-1");
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10).split("-").reverse().join("-");
    const csv = ["DATE,CHALLAN NO,COMPANY NAME,MODAL NO,LOT NO / S/N.: ,QTY,STATUS,SALES TEAM NAME", `${today},L-1,ACME,B2PB-B1D,,1,FOR TRIAL,RAVI`].join("\n");
    await owner.request(`${base}/api/challans/register`, { method: "POST", body: csv, headers: { "x-file-name": "r.csv" } });
    const challanId = (await owner.api.challans.list.query()).challans[0]!.id;
    // As if it had been uploaded by the version before dispatch.
    const { teamId } = (await raw.collection("challans").findOne({ _id: new ObjectId(challanId) }))!;
    await raw.collection("challans").updateOne({ _id: new ObjectId(challanId) }, { $unset: { dispatch: "" } });
    await raw.collection("teams").updateOne({ _id: teamId }, { $unset: { dispatchSince: "" } });
    expect(await owner.api.dispatch.get.query({ challanId })).toMatchObject({ state: "register" });
    expect((await owner.api.challans.get.query({ id: challanId })).dispatch).toBe("register");
    await expect(owner.api.dispatch.addPhoto.mutate({ challanId, fileId: (await owner.upload(png(803))).body.id })).rejects.toThrow(/went out when the register was uploaded/);
  });

  it("shows the owner who did what, every sign-in, and lets the owner block or remove members", async () => {
    const owner = await signUp();
    const invite = (await owner.api.auth.account.query()).inviteCode!;
    const worker = await signUp(invite);
    const workerEmail = (await worker.api.auth.account.query()).email;

    // A change is logged with who did it and a link to it.
    const invoice = await confirmedInvoice(worker, "AUDIT-1");
    const batchId = await worker.api.receiving.createBatch.mutate({ name: "Dock 3", invoiceId: invoice.id });
    const photoId = await worker.api.receiving.addItem.mutate({ batchId, fileId: null });
    await worker.api.receiving.confirm.mutate({ ...item(photoId, invoice.lines[0]!.id), acceptDuplicate: false });
    await worker.api.receiving.void.mutate({ photoId, reason: "Wrong box" });
    const workerId = (await owner.api.auth.account.query()).members.find((m) => !m.you)!.id;
    const log = await owner.api.team.activity.query({ userId: workerId });
    const texts = log.entries.map((e) => e.text);
    expect(texts[0]).toMatch(/^Undid the receipt of 10 × B2PB-B1D in batch “Dock 3”\. Reason: Wrong box$/);
    expect(texts).toContain("Received 10 × B2PB-B1D in batch “Dock 3”");
    expect(texts).toContain("Started batch “Dock 3”");
    expect(texts.some((t) => /^Confirmed invoice AUDIT-1/.test(t))).toBe(true);
    expect(log.entries[0]).toMatchObject({ link: `/receiving/${batchId}`, userId: workerId });
    // Readings saved as the receiver types aren't logged; one day's filter works.
    expect(texts.some((t) => t.startsWith("Did "))).toBe(false);
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    expect((await owner.api.team.activity.query({ day: today })).entries.length).toBe(log.entries.length);
    expect((await owner.api.team.activity.query({ day: "2020-01-01" })).entries).toEqual([]);

    // Sign-ins: wrong password, a good one, and what the owner sees of members.
    const stranger = person();
    await expect(stranger.api.auth.login.mutate({ email: workerEmail, password: "not the password" })).rejects.toThrow(/don't match/);
    await stranger.api.auth.login.mutate({ email: workerEmail, password: "a long password" });
    const signins = await owner.api.team.signins.query({ userId: workerId });
    expect(signins.entries.map((e) => e.event)).toEqual(["signed_in", "wrong_password", "joined"]);
    expect(signins.entries[0]).toMatchObject({ email: workerEmail, device: expect.any(String), ip: expect.any(String) });
    const members = (await owner.api.auth.account.query()).members;
    expect(members.find((m) => m.id === workerId)).toMatchObject({ email: workerEmail, lastSignIn: expect.any(String), blocked: false, you: false });
    // Members don't see emails, the logs or the controls.
    expect((await worker.api.auth.account.query()).members.every((m) => m.email === "" && m.joined === null)).toBe(true);
    await expect(worker.api.team.activity.query({})).rejects.toThrow(/Only the team owner/);
    await expect(worker.api.team.block.mutate({ userId: workerId, blocked: true })).rejects.toThrow(/Only the team owner/);

    // Blocking signs them out everywhere and stops sign-in; unblocking lets them back.
    await owner.api.team.block.mutate({ userId: workerId, blocked: true });
    expect(await stranger.api.auth.me.query()).toBeNull();
    await expect(worker.api.receiving.createBatch.mutate({ name: "x", invoiceId: null })).rejects.toThrow(/Sign in to continue/);
    await expect(stranger.api.auth.login.mutate({ email: workerEmail, password: "a long password" })).rejects.toThrow(/This account is blocked/);
    expect((await owner.api.team.signins.query({ userId: workerId })).entries[0]!.event).toBe("blocked");
    await owner.api.team.block.mutate({ userId: workerId, blocked: false });
    await stranger.api.auth.login.mutate({ email: workerEmail, password: "a long password" });
    expect(await stranger.api.auth.me.query()).toMatchObject({ role: "member" });

    // The owner can't block or remove themselves; another team's member is out of reach.
    const ownerId = members.find((m) => m.you)!.id;
    await expect(owner.api.team.remove.mutate({ userId: ownerId })).rejects.toThrow(/your own account/);
    await expect((await signUp()).api.team.remove.mutate({ userId: workerId })).rejects.toThrow(/isn't in your team/);

    // Removing deletes the account; the log keeps their name.
    await owner.api.team.remove.mutate({ userId: workerId });
    expect(await stranger.api.auth.me.query()).toBeNull();
    expect((await owner.api.auth.account.query()).members).toHaveLength(1);
    const after = (await owner.api.team.activity.query({})).entries.map((e) => e.text);
    expect(after[0]).toMatch(/^Removed .+ from the team$/);
    expect(after).toContain("Blocked " + members.find((m) => m.id === workerId)!.name);
  });

  it("keeps serial numbers with their line, and learns each supplier from confirmed invoices", async () => {
    const p = await signUp();
    // Made up, in the layout of a photographed invoice: a description, the model under it, a serial per unit.
    const page = (number: string, code: string) =>
      [
        "TAX INVOICE",
        "Register Office:",
        "Invoice No.   e-Way Bill No.   Dated",
        `F/2, 1st Ff oor Me Jgies Pvt. Ltd   ${number} 612200000001 17-Dec-26`,
        "Dispatch From:-",
        "Acme Panels Pvt. Ltd   Dispatch Doc No",
        "PAID BY CARRIER",
        "Buyer (Bill to)",
        "Sample Traders",
        "Description of Goods   HSN/SAC| GST | Quantity   Rate [per Amount",
        "1 Touch Panel Ethernet,DC   85389000 18 % 3.00 Nos.| 11,000.00 Nos   33,000.00",
        code,
        "QX2620454500669 QX 2620454500661",
        "QX2620454500683",
        "SGST 2,970.00",
      ].join("\n");
    const first = await p.api.invoices.create.mutate({ fileId: null });
    await p.api.invoices.applyReading.mutate({ id: first, replace: false, text: { full: page("QRSL-TI234126-27", "PQXET6400WAD") } });
    let read = await p.api.invoices.get.query({ id: first });
    expect(read).toMatchObject({ supplier: "Acme Panels Pvt. Ltd.", invoiceNumber: "QRSL-TI234126-27" });
    expect(read.lines).toMatchObject([{ productCode: "PQXET6400WAD", orderedQty: 3, serials: ["QX2620454500669", "QX2620454500661", "QX2620454500683"] }]);
    // The person fixes the number and confirms. Saving keeps the serials.
    const lines = read.lines.map((l) => ({ id: l.id, productCode: l.productCode, description: l.description, orderedQty: l.orderedQty }));
    await p.api.invoices.confirm.mutate({ id: first, version: read.version, supplier: read.supplier, invoiceNumber: "QRSL-T1234/26-27", invoiceDate: read.invoiceDate, lines });
    read = await p.api.invoices.get.query({ id: first });
    expect(read.lines[0]!.serials).toHaveLength(3);

    // The next invoice from them: the number takes their shape, and a misread "6" in a known code is fixed.
    const second = await p.api.invoices.create.mutate({ fileId: null });
    await p.api.invoices.applyReading.mutate({ id: second, replace: false, text: { full: page("QRSL-TI240126-27", "PQXETO400WAD") } });
    expect(await p.api.invoices.get.query({ id: second })).toMatchObject({
      supplier: "Acme Panels Pvt. Ltd.",
      invoiceNumber: "QRSL-T1240/26-27",
      lines: [{ productCode: "PQXET6400WAD" }],
    });

    // The live scan asks the same question while the camera is still over the paper, and nothing is saved.
    const before = await p.api.invoices.list.query({ search: "" });
    const tried = await p.api.invoices.tryReading.mutate({ text: { full: page("QRSL-TI250126-27", "PQXETO400WAD") } });
    expect(tried).toMatchObject({ supplier: "Acme Panels Pvt. Ltd.", invoiceNumber: "QRSL-T1250/26-27", lines: [{ productCode: "PQXET6400WAD", orderedQty: 3 }] });
    expect(tried.lines[0]!.serials).toHaveLength(3);
    expect(await p.api.invoices.list.query({ search: "" })).toEqual(before);
  });

  it("receives one product listed on several lines as one, filling each line in turn", async () => {
    const p = await signUp();
    const tb2 = { productCode: "SA-TB2", description: "TRIANGLE 2HOLE", orderedQty: 10 as number | null };
    const invoice = await confirmedInvoice(p, "SPLIT-1", [tb2, { ...tb2, orderedQty: 8 }, { productCode: "B2PB-B1D", description: "", orderedQty: 5 }, { ...tb2, productCode: "sa tb2" }]);
    const [l1, l2, other, l4] = invoice.lines;
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Pallet", invoiceId: invoice.id });
    const add = () => p.api.receiving.addItem.mutate({ batchId, fileId: null });
    const balances = async () => Object.fromEntries((await p.api.invoices.get.query({ id: invoice.id })).lines.map((l) => [l.id, l.balance])) as Record<string, { received: number; pending: number; excess: number }>;

    const first = await add();
    const confirmed = await p.api.receiving.confirm.mutate({ ...item(first, l2!.id, { productCode: "SA-TB2", unitsPerBox: 1, boxes: 20, total: 20 }), acceptDuplicate: false });
    expect(confirmed.receipt.allocations).toEqual([{ invoiceLineId: l1!.id, qty: 10 }, { invoiceLineId: l2!.id, qty: 8 }, { invoiceLineId: l4!.id, qty: 2 }]);
    let b = await balances();
    expect([b[l1!.id]!.received, b[l2!.id]!.received, b[l4!.id]!.pending, b[other!.id]!.received]).toEqual([10, 8, 8, 0]);

    const second = await add();
    await p.api.receiving.confirm.mutate({ ...item(second, l1!.id, { unitsPerBox: 1, boxes: 12, total: 12 }), acceptDuplicate: false });
    b = await balances();
    expect(b[l4!.id]!).toMatchObject({ received: 14, pending: 0, excess: 4 });

    await p.api.receiving.void.mutate({ photoId: first, reason: "Recount" });
    b = await balances();
    expect([b[l1!.id]!.received, b[l2!.id]!.received, b[l4!.id]!.received]).toEqual([0, 0, 12]);

    // A line that only received part of a split can't be removed either.
    await p.api.receiving.confirm.mutate({ ...item(first, l1!.id, { unitsPerBox: 1, boxes: 1, total: 1 }), acceptDuplicate: true });
    await p.api.invoices.reopen.mutate({ id: invoice.id });
    const open = await p.api.invoices.get.query({ id: invoice.id });
    const keep = open.lines.filter((l) => l.id !== l4!.id).map(({ balance: _, unit: __, ...l }) => l);
    await expect(
      p.api.invoices.save.mutate({ id: open.id, version: open.version, supplier: open.supplier, invoiceNumber: open.invoiceNumber, invoiceDate: open.invoiceDate, lines: keep }),
    ).rejects.toThrow(/already has confirmed receipts/);
  });

  it("still counts receipts saved before splitting existed", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "OLD-RECEIPT");
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Old", invoiceId: invoice.id });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: null });
    await p.api.receiving.confirm.mutate({ ...item(photoId, invoice.lines[0]!.id), acceptDuplicate: false });
    const { ObjectId } = await import("mongodb");
    await raw.collection("receipts").updateOne({ photoId: new ObjectId(photoId) }, { $unset: { allocations: "" } });
    expect((await p.api.invoices.get.query({ id: invoice.id })).lines[0]!.balance.received).toBe(10);
    const [view] = (await p.api.receiving.batch.query({ id: batchId })).items;
    expect(view!.receipt!.allocations).toEqual([{ invoiceLineId: invoice.lines[0]!.id, qty: 10 }]);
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
    await expect(send()).rejects.toThrow(/Link this delivery/);
    await p.api.receiving.linkBatch.mutate({ batchId, invoiceId: invoice.id });
    await expect(send({ invoiceLineId: other.lines[0]!.id })).rejects.toThrow(/isn't on this delivery's invoice/);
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
    await expect(p.api.invoices.discard.mutate({ id: invoice.id })).rejects.toThrow(/delivery is linked/);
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

  it("keeps the invoice's spelling of a code the phone misread by look-alike characters", async () => {
    const p = await signUp();
    const invoice = await confirmedInvoice(p, "SENS-1", [{ productCode: "E2B 2076A", description: "E2B-S08KN04-WP-C1 2M OMI", orderedQty: 30 }]);
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Sensors", invoiceId: invoice.id });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: (await p.upload(png(7))).body.id });
    await p.api.receiving.applyReading.mutate({ photoId, text: "TYPE E2B-SOBKNO4-WP-C1\nPROXIMITY SENSOR\nQTY. 1", barcode: "" });
    const read = (await p.api.receiving.batch.query({ id: batchId })).items[0]!;
    expect(read).toMatchObject({ productCode: "E2B-S08KN04-WP-C1", readAs: "E2B-SOBKNO4-WP-C1", suggestedLineId: invoice.lines[0]!.id });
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

  it("keeps boxes a person marked on the photo", async () => {
    const p = await signUp();
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Marked", invoiceId: null });
    const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: (await p.upload(png(8))).body.id });
    await p.api.receiving.applyReading.mutate({ photoId, text: "MODEL: SPC1-35-E", barcode: "", boxesSeen: { count: 2, by: "labels", spots: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, { x: 0.5, y: 0.1, w: 0.2, h: 0.2 }], turns: 0 } });
    const marks = [0.05, 0.35, 0.65].map((x) => ({ x, y: 0.4, w: 0.2, h: 0.2, angle: 3 }));
    await p.api.receiving.saveItem.mutate({ ...item(photoId, null, { boxes: 3, total: 3 }), marks });
    const saved = (await p.api.receiving.batch.query({ id: batchId })).items[0]!;
    expect(saved).toMatchObject({ boxes: 3, boxesSeen: { count: 3, by: "marked", turns: 0 } });
    const stored = await raw.collection("receivingPhotos").findOne({ _id: new (await import("mongodb")).ObjectId(photoId) });
    expect(stored?.autoSeen).toEqual({ count: 2, by: "labels" });
    expect(saved.boxesSeen!.spots[2]).toEqual({ x: 0.65, y: 0.4, w: 0.2, h: 0.2 });
    await expect(p.api.receiving.saveItem.mutate({ ...item(photoId, null), marks: [{ x: 2, y: 0, w: 0.1, h: 0.1 }] })).rejects.toThrow();
    // Saving without marks leaves the marked ones alone.
    await p.api.receiving.saveItem.mutate(item(photoId, null, { boxes: 3, total: 6, unitsPerBox: 2 }));
    expect((await p.api.receiving.batch.query({ id: batchId })).items[0]!.boxesSeen).toMatchObject({ by: "marked", count: 3 });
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
    const crossSite = await p.request(`${base}/api/rpc/auth.logout`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" });
    expect(crossSite.status).toBe(403);
    const { email } = await p.api.auth.account.query();
    for (let i = 0; i < 10; i++) await expect(person("203.0.113.8").api.auth.login.mutate({ email, password: "wrong" })).rejects.toThrow(/don't match/);
    await expect(person("203.0.113.8").api.auth.login.mutate({ email, password: "a long password" })).rejects.toThrow(/Wait 15 minutes/);
  });

  it("signs out for good and stores no usable secrets", async () => {
    const p = await signUp();
    const token = p.cookie().split("=")[1]!;
    expect(await raw.collection("sessions").findOne({ _id: token as never })).toBeNull();
    const { email } = await p.api.auth.account.query();
    expect((await raw.collection("users").findOne({ email }))!.passwordHash).toMatch(/^scrypt\$/);
    await p.api.auth.logout.mutate();
    const replay = await fetch(`${base}/api/rpc/invoices.list?input=${encodeURIComponent('{"search":""}')}`, { headers: { cookie: `stockroom_session=${token}` } });
    expect(replay.status).toBe(401);
  });
});

describe.skipIf(!mongo)("set up for a public address", () => {
  it("needs the setup code for a new team but not for a teammate, and keeps files in MongoDB", async () => {
    const hosted = await startPython({ mongo: mongo!.uri, db: mongo!.db, fileStore: "mongodb", signupCode: "open sesame 42", trustProxy: 1 });
    const local = base;
    base = hosted.url;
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
      const guesser = "203.0.113.7";
      for (let i = 0; i < 10; i++) await person(guesser).api.auth.register.mutate({ ...form, signupCode: "wrong" }).catch(() => {});
      await expect(person(guesser).api.auth.register.mutate({ ...form, email: "late@example.test", signupCode: "open sesame 42" })).rejects.toThrow(/Wait 15 minutes/);
      // Only the guessing device is locked: anyone else can still sign up.
      await person().api.auth.register.mutate({ ...form, email: "other@example.test", signupCode: "open sesame 42" });
    } finally {
      base = local;
      await hosted.stop();
    }
  });
});

describe.skipIf(!mongo)("invoices from email", () => {
  const INVOICE_LINES = [
    "TAX INVOICE (ORIGINAL FOR RECIPIENT)",
    "Autonics Automation India Pvt. Ltd.",
    "Plot No. 12, Example Industrial Area",
    "GSTIN/UIN: 27ABCDE1234F1Z5",
    "Invoice No. AUTO/26-27/3316 Dated 14-12-2026",
    "Buyer (Bill to)",
    "Sample Panels Private Limited",
    "Sl Description of Goods HSN/SAC Quantity Rate per Amount",
    "1 B2PB-B1D 85365090 20 Units 450.00 Units 9,000.00",
    "Total 20 Units 10,620.00",
  ];
  async function textPdf(lines: string[]) {
    const doc = await PDFDocument.create();
    const page = doc.addPage([595, 842]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    lines.forEach((line, i) => page.drawText(line, { x: 40, y: 790 - i * 18, size: 10, font }));
    return Buffer.from(await doc.save());
  }
  async function scannedPdf() {
    const doc = await PDFDocument.create();
    const page = doc.addPage([595, 842]);
    const image = await doc.embedPng(await sharp({ create: { width: 400, height: 560, channels: 3, background: "#f4f4f4" } }).png().toBuffer());
    page.drawImage(image, { x: 0, y: 0, width: 595, height: 842 });
    return Buffer.from(await doc.save());
  }
  const send = (key: string, bytes: Buffer, mailId: string, extra: Record<string, string> = {}) =>
    fetch(`${base}/api/intake/invoices`, {
      method: "POST",
      body: bytes as unknown as BodyInit,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/pdf",
        "x-mail-id": encodeURIComponent(mailId),
        "x-mail-from": encodeURIComponent("Autonics Billing <billing@autonics.example>"),
        "x-mail-subject": encodeURIComponent("Invoice AUTO/26-27/3316 – ₹10,620"),
        "x-mail-date": encodeURIComponent("2026-12-14T09:30:00.000Z"),
        "x-file-name": encodeURIComponent("AUTO-3316.pdf"),
        ...extra,
      },
    });

  it("turns an emailed PDF into a filled-in draft, once", async () => {
    const owner = await signUp();
    const key = await owner.api.auth.createEmailKey.mutate();
    expect(key).toMatch(/^sr_mail_/);

    const pdf = await textPdf(INVOICE_LINES);
    const first = await send(key, pdf, "msg-1:0");
    expect(first.status).toBe(201);
    const created = (await first.json()) as { status: string; invoiceId: string; read: boolean };
    expect(created).toMatchObject({ status: "created", read: true });

    const invoice = await owner.api.invoices.get.query({ id: created.invoiceId });
    expect(invoice).toMatchObject({
      status: "draft",
      supplier: "Autonics Automation India Pvt. Ltd.",
      invoiceNumber: "AUTO/26-27/3316",
      invoiceDate: "2026-12-14",
      fromEmail: { from: "Autonics Billing <billing@autonics.example>", subject: "Invoice AUTO/26-27/3316 – ₹10,620" },
    });
    expect(invoice.lines.map((l) => [l.productCode, l.orderedQty])).toEqual([["B2PB-B1D", 20]]);
    expect(invoice.history).toEqual([]);
    expect((await owner.api.invoices.list.query({ search: "" })).invoices.find((i) => i.id === created.invoiceId)?.fromEmail).toBe(true);

    // The script sending the same attachment again, or the same PDF in another mail.
    const again = await send(key, pdf, "msg-1:0");
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ status: "duplicate", invoiceId: created.invoiceId });
    const forwarded = await send(key, pdf, "msg-2:0");
    expect(await forwarded.json()).toEqual({ status: "duplicate", invoiceId: created.invoiceId });
    // A fresh copy from the supplier: different bytes, same supplier and number. Nothing is left behind.
    const files = await raw.collection("files").countDocuments();
    const resent = await send(key, await textPdf([...INVOICE_LINES, "Copy sent again on request"]), "msg-5:0");
    expect(await resent.json()).toEqual({ status: "duplicate", invoiceId: created.invoiceId });
    expect(await raw.collection("files").countDocuments()).toBe(files);

    // A scan can't be checked: it is only taken from a sender on the script's supplier list,
    // and then arrives unread, to be read on the phone when opened.
    const before = await raw.collection("files").countDocuments();
    const untrustedScan = await send(key, await scannedPdf(), "msg-3:0");
    expect(untrustedScan.status).toBe(422);
    expect(await raw.collection("files").countDocuments()).toBe(before);
    const scan = (await (await send(key, await scannedPdf(), "msg-3:1", { "x-mail-trusted": "1" })).json()) as { status: string; read: boolean; invoiceId: string };
    expect(scan).toMatchObject({ status: "created", read: false });
    expect((await owner.api.invoices.get.query({ id: scan.invoiceId })).reading).toBeNull();

    expect((await send(key, Buffer.from("not a pdf at all"), "msg-4:0")).status).toBe(422);
    expect((await owner.api.auth.account.query()).emailIntake).toMatchObject({ lastFrom: "Autonics Billing <billing@autonics.example>" });
  });

  it("turns away personal PDFs without storing them", async () => {
    const owner = await signUp();
    const key = await owner.api.auth.createEmailKey.mutate();
    const filesBefore = await raw.collection("files").countDocuments();
    const skipped = async (bytes: Buffer, id: string) => {
      const response = await send(key, bytes, id, { "x-mail-trusted": "1" });
      expect(response.status).toBe(422);
      return ((await response.json()) as { reason: string }).reason;
    };
    expect(
      await skipped(
        await textPdf(["Flipkart Axis Bank Credit Card Statement", "Statement period 16-11-2026 to 15-12-2026", "Total Amount Due 12,450.00", "Minimum Amount Due 620.00", "Payment Due Date 05-01-2027"]),
        "p-1:0",
      ),
    ).toMatch(/bank or personal/);
    expect(await skipped(await textPdf(["Thank you for your order", "Order total 1,299", "Delivered to Dev, Pune"]), "p-2:0")).toMatch(/GST invoice/);

    // Bank statements are usually password-protected.
    const { execFileSync } = await import("node:child_process");
    const { writeFile, readFile } = await import("node:fs/promises");
    await writeFile(path.join(storage, "plain.pdf"), await textPdf(INVOICE_LINES));
    execFileSync("qpdf", ["--encrypt", "secret", "owner", "256", "--", path.join(storage, "plain.pdf"), path.join(storage, "locked.pdf")]);
    expect(await skipped(await readFile(path.join(storage, "locked.pdf")), "p-3:0")).toMatch(/password/);

    expect(await raw.collection("files").countDocuments()).toBe(filesBefore);
    // Nothing about a skipped mail is kept on the team either.
    const team = await raw.collection("teams").findOne({ "intake.keyHash": { $exists: true }, name: (await owner.api.auth.account.query()).teamName });
    expect(JSON.stringify(team)).not.toMatch(/Statement|Flipkart|order/i);

    // A supplier's invoice is still taken.
    expect((await send(key, await textPdf(INVOICE_LINES), "p-5:0")).status).toBe(201);
  });

  it("deletes an emailed invoice with its document, and doesn't take the same mail in again", async () => {
    const owner = await signUp();
    const key = await owner.api.auth.createEmailKey.mutate();
    const made = (await (await send(key, await textPdf(INVOICE_LINES), "d-1:0")).json()) as { invoiceId: string };
    const fileId = (await owner.api.invoices.get.query({ id: made.invoiceId })).file!.id;
    expect((await owner.request(`${base}/api/files/${fileId}`)).status).toBe(200);
    await owner.api.invoices.discard.mutate({ id: made.invoiceId });
    expect((await owner.request(`${base}/api/files/${fileId}`)).status).toBe(404);
    expect((await owner.api.invoices.list.query({ search: "" })).invoices.some((i) => i.id === made.invoiceId)).toBe(false);
    expect((await send(key, await textPdf(INVOICE_LINES), "d-1:0")).status).toBe(200);
  });

  it("only takes invoices with the team's current key", async () => {
    const owner = await signUp();
    const member = await signUp((await owner.api.auth.account.query()).inviteCode!);
    await expect(member.api.auth.createEmailKey.mutate()).rejects.toThrow(/owner/);

    const pdf = await textPdf(INVOICE_LINES);
    expect((await send("sr_mail_wrong", pdf, "m:0")).status).toBe(401);
    expect((await send("", pdf, "m:0")).status).toBe(401);

    const oldKey = await owner.api.auth.createEmailKey.mutate();
    const newKey = await owner.api.auth.createEmailKey.mutate();
    expect((await send(oldKey, pdf, "m:0")).status).toBe(401);
    expect((await send(newKey, pdf, "m:0", { "x-mail-id": "" })).status).toBe(400);
    const made = (await (await send(newKey, pdf, "m:0")).json()) as { invoiceId: string };

    // Another team never sees it, even with the same PDF arriving in its own mail.
    const stranger = await signUp();
    await expect(stranger.api.invoices.get.query({ id: made.invoiceId })).rejects.toThrow();
    const theirKey = await stranger.api.auth.createEmailKey.mutate();
    expect((await send(theirKey, pdf, "m:0")).status).toBe(201);

    await owner.api.auth.turnOffEmail.mutate();
    expect((await send(newKey, pdf, "m:9")).status).toBe(401);
    expect((await owner.api.auth.account.query()).emailIntake).toBeNull();
  });
});

describe.skipIf(!mongo)("deleting old box photos", () => {
  it("deletes counted and removed box photos after 72 hours, and keeps invoices and unfinished items", async () => {
    const p = await signUp();
    const invoiceFile = (await p.upload(png(901))).body.id;
    const invoiceId = await p.api.invoices.create.mutate({ fileId: invoiceFile });
    await p.api.invoices.confirm.mutate({ id: invoiceId, version: 1, supplier: "Acme Pvt. Ltd.", invoiceNumber: "C-1", invoiceDate: "2026-12-14", lines: [{ productCode: "B2PB-B1D", description: "", orderedQty: 20 }] });
    const lineId = (await p.api.invoices.get.query({ id: invoiceId })).lines[0]!.id;
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Dock", invoiceId });
    const add = async (seed: number) => {
      const fileId = (await p.upload(png(seed))).body.id;
      return { fileId, photoId: await p.api.receiving.addItem.mutate({ batchId, fileId }) };
    };
    const counted = await add(902);
    const unfinished = await add(903);
    const discarded = await add(904);
    const recent = await add(905);
    const corrected = await add(907);
    const orphan = (await p.upload(png(906))).body.id;
    await p.api.receiving.confirm.mutate({ ...item(counted.photoId, lineId, { boxes: 2, total: 2 }), acceptDuplicate: false });
    await p.api.receiving.confirm.mutate({ ...item(recent.photoId, lineId, { boxes: 1, total: 1 }), acceptDuplicate: false });
    await p.api.receiving.discardItem.mutate({ photoId: discarded.photoId });
    const marks = [0.1, 0.5].map((x) => ({ x, y: 0.2, w: 0.3, h: 0.25 }));
    await p.api.receiving.confirm.mutate({ ...item(corrected.photoId, lineId, { boxes: 2, total: 2 }), marks, acceptDuplicate: false });

    const { ObjectId } = await import("mongodb");
    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 3600 * 1000);
    const old = [invoiceFile, counted.fileId, unfinished.fileId, discarded.fileId, orphan, corrected.fileId].map((id) => new ObjectId(id));
    await raw.collection("files").updateMany({ _id: { $in: old } }, { $set: { "uploaded.at": fourDaysAgo } });
    const keys = Object.fromEntries((await raw.collection("files").find({ _id: { $in: old } }).toArray()).map((f) => [f._id.toHexString(), f.storageKey as string]));

    expect(await removeOldPhotos()).toBeGreaterThanOrEqual(3);
    expect(await removeOldPhotos()).toBe(0); // nothing left to do

    const exists = async (id: string) => (await p.request(`${base}/api/files/${id}`)).status === 200;
    expect(await exists(counted.fileId)).toBe(false);
    expect(await exists(discarded.fileId)).toBe(false);
    expect(await exists(orphan)).toBe(false);
    expect(await exists(invoiceFile)).toBe(true);
    expect(await exists(unfinished.fileId)).toBe(true);
    expect(await exists(recent.fileId)).toBe(true);
    // A photo whose box count was corrected by hand is training data, kept while that is switched on.
    expect(await exists(corrected.fileId)).toBe(KEEP_CORRECTED_PHOTOS);
    // The contents are really gone, not just hidden.
    expect(await stored(keys[counted.fileId]!)).toBe(false);

    const items = Object.fromEntries((await p.api.receiving.batch.query({ id: batchId })).items.map((i) => [i.id, i]));
    expect(items[counted.photoId]).toMatchObject({ photoRemoved: true, total: 2 });
    expect(items[unfinished.photoId]!.photoRemoved).toBe(false);

    // The same photo uploaded again is still recognised as already counted.
    const again = await p.api.receiving.addItem.mutate({ batchId, fileId: (await p.upload(png(902))).body.id });
    const copy = (await p.api.receiving.batch.query({ id: batchId })).items.find((i) => i.id === again)!;
    expect(copy.duplicate).toEqual({ countedAlready: true });

    // Once an unfinished item is confirmed, its old photo goes on the next run.
    await p.api.receiving.confirm.mutate({ ...item(unfinished.photoId, lineId, { boxes: 1, total: 1 }), acceptDuplicate: false });
    await removeOldPhotos();
    expect(await exists(unfinished.fileId)).toBe(false);

    // Reports still build and say what happened.
    const pdf = await p.request(`${base}/api/reports/invoices/${invoiceId}/pdf`);
    expect(pdf.status).toBe(200);
    const xlsx = await p.request(`${base}/api/reports/invoices/${invoiceId}/xlsx`);
    expect(xlsx.status).toBe(200);
  });
});

describe.skipIf(!mongo)("box-count training data", () => {
  it("exports hand-corrected photos with their boxes in YOLO format, for the owner only", async () => {
    const owner = await signUp();
    const member = await signUp((await owner.api.auth.account.query()).inviteCode!);
    expect(await owner.api.reports.training.query()).toEqual({ marked: 0, stored: 0, keptForTraining: KEEP_CORRECTED_PHOTOS });
    expect((await owner.request(`${base}/api/training/boxes.zip`)).status).toBe(404);

    const batchId = await owner.api.receiving.createBatch.mutate({ name: "Dock", invoiceId: null });
    const photoId = await owner.api.receiving.addItem.mutate({ batchId, fileId: (await owner.upload(await sharp({ create: { width: 400, height: 300, channels: 3, background: "#a08060" } }).jpeg().toBuffer(), "stack.jpg")).body.id });
    await owner.api.receiving.applyReading.mutate({ photoId, text: "MODEL: B2PB-B1D", barcode: "", boxesSeen: { count: 2, by: "labels", spots: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, { x: 0.4, y: 0.1, w: 0.2, h: 0.2 }], turns: 0 } });
    const marks = [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, { x: 0.4, y: 0.1, w: 0.2, h: 0.2 }, { x: 0.6, y: 0.5, w: 0.3, h: 0.4 }];
    await owner.api.receiving.saveItem.mutate({ ...item(photoId, null, { boxes: 3, total: 3, unitsPerBox: 1, productCode: "B2PB-B1D" }), marks });
    // Uncorrected photos aren't training data.
    await owner.api.receiving.addItem.mutate({ batchId, fileId: (await owner.upload(png(951))).body.id });

    expect(await owner.api.reports.training.query()).toMatchObject({ marked: 1, stored: 1 });
    expect((await member.request(`${base}/api/training/boxes.zip`)).status).toBe(403);
    const response = await owner.request(`${base}/api/training/boxes.zip`);
    expect(response.status).toBe(200);
    const JSZip = (await import("jszip")).default;
    const zip = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
    expect(Object.keys(zip.files).filter((f) => !f.endsWith("/")).sort()).toEqual(["README.txt", "classes.txt", `images/${photoId}.jpg`, `labels/${photoId}.txt`, "photos.csv"].sort());
    expect(await zip.file(`labels/${photoId}.txt`)!.async("string")).toBe("0 0.200000 0.200000 0.200000 0.200000\n0 0.500000 0.200000 0.200000 0.200000\n0 0.750000 0.700000 0.300000 0.400000\n");
    const rows = (await zip.file("photos.csv")!.async("string")).trim().split("\n");
    expect(rows[1]).toBe(`${photoId},images/${photoId}.jpg,3,2,labels,B2PB-B1D,${rows[1]!.split(",")[6]}`);
    expect((await sharp(await zip.file(`images/${photoId}.jpg`)!.async("nodebuffer")).metadata()).width).toBe(400);
  });
});

describe.skipIf(!mongo)("suppliers", () => {
  it("groups invoices by company however its name was written, with totals", async () => {
    const p = await signUp();
    const make = async (supplier: string, number: string, ordered: number) => {
      const id = await p.api.invoices.create.mutate({ fileId: null });
      await p.api.invoices.confirm.mutate({ id, version: 1, supplier, invoiceNumber: number, invoiceDate: "2026-12-15", lines: [{ productCode: "X-1", description: "", orderedQty: ordered }] });
    };
    await make("Autonics Automation India Pvt. Ltd.", "A-1", 10);
    await make("Autonics Automat ion India Pvt. Ltd.", "A-2", 20);
    await make("AUTONICS AUTOMATION INDIA PRIVATE LIMITED", "A-3", 5);
    await make("Autonics Automation India Pvt. Ltd.", "A-4", 5);
    await make("AVINYA ENGINEERS Pvt. Ltd.", "V-1", 5);
    await p.api.invoices.create.mutate({ fileId: null });

    const list = await p.api.suppliers.list.query();
    const autonics = list.find((c) => c.key === "autonicsautomationindia")!;
    expect(autonics).toMatchObject({ name: "Autonics Automation India Pvt. Ltd.", invoiceCount: 4, toReview: 0, totals: { ordered: 40, received: 0 }, logo: null });
    expect(list.map((c) => c.key)).toEqual(expect.arrayContaining(["avinyaengineers", "unknown"]));
    expect(list[0]!.key).toBe("unknown"); // the one with an invoice to review comes first
    const page = await p.api.suppliers.get.query({ key: "autonicsautomationindia" });
    expect(page.invoices.map((i) => i.invoiceNumber).sort()).toEqual(["A-1", "A-2", "A-3", "A-4"]);
    await expect(p.api.suppliers.get.query({ key: "nobody" })).rejects.toThrow(/no invoices/);
  });

  it("fetches a logo from the website, keeps an uploaded one, and shows it only to the team", async () => {
    const p = await signUp();
    const id = await p.api.invoices.create.mutate({ fileId: null });
    await p.api.invoices.confirm.mutate({ id, version: 1, supplier: "Autonics Automation India Pvt. Ltd.", invoiceNumber: "L-1", invoiceDate: "2026-12-15", lines: [{ productCode: "X-1", description: "", orderedQty: 1 }] });
    const key = "autonicsautomationindia";

    await expect(p.api.suppliers.setWebsite.mutate({ key, website: "not a website" })).rejects.toThrow(/web address/);
    expect(await p.api.suppliers.setWebsite.mutate({ key, website: "https://www.unknown-site.com/x" })).toEqual({ logoFound: false });
    expect(await p.api.suppliers.get.query({ key })).toMatchObject({ website: "unknown-site.com", logo: null });

    expect(await p.api.suppliers.setWebsite.mutate({ key, website: "autonics.com" })).toEqual({ logoFound: true });
    const withLogo = await p.api.suppliers.get.query({ key });
    expect(withLogo.logo).toMatch(/^\/api\/suppliers\/autonicsautomationindia\/logo\?v=\d+$/);
    const logo = await p.request(`${base}${withLogo.logo}`);
    expect(logo.headers.get("content-type")).toBe("image/png");
    expect((await sharp(Buffer.from(await logo.arrayBuffer())).metadata()).width).toBe(160);

    const upload = (await p.upload(await sharp({ create: { width: 300, height: 100, channels: 3, background: "#1a4fa3" } }).png().toBuffer(), "logo.png")).body.id;
    await p.api.suppliers.setLogo.mutate({ key, fileId: upload });
    const uploaded = (await p.api.suppliers.get.query({ key })).logo;
    await p.api.suppliers.setWebsite.mutate({ key, website: "autonics.com" });
    expect((await p.api.suppliers.get.query({ key })).logo).toBe(uploaded);

    const stranger = await signUp();
    expect((await stranger.request(`${base}/api/suppliers/${key}/logo`)).status).toBe(404);
    await expect(stranger.api.suppliers.setWebsite.mutate({ key, website: "autonics.com" })).rejects.toThrow(/no invoices/);
    await expect(stranger.api.suppliers.setLogo.mutate({ key, fileId: upload })).rejects.toThrow(/no invoices/);
    expect((await fetch(`${base}/api/suppliers/${key}/logo`)).status).toBe(401);

    await p.api.suppliers.removeLogo.mutate({ key });
    expect((await p.api.suppliers.get.query({ key })).logo).toBeNull();
  });
});

describe.skipIf(!mongo)("reports", () => {
  const photo = (r: number) => sharp({ create: { width: 640, height: 480, channels: 3, background: { r, g: 120, b: 80 } } }).jpeg().toBuffer();

  it("lists what needs attention and totals products across invoices", async () => {
    const p = await signUp();
    const draft = await p.api.invoices.create.mutate({ fileId: null });
    const invoice = await confirmedInvoice(p, "REP-1", [{ productCode: "SA-TB2", description: "TRIANGLE 2HOLE", orderedQty: 10 }, { productCode: "sa tb2", description: "", orderedQty: 10 }]);
    await confirmedInvoice(p, "REP-2", [{ productCode: "SA-TB2", description: "", orderedQty: 5 }]);
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Dock", invoiceId: invoice.id });
    const counted = await p.api.receiving.addItem.mutate({ batchId, fileId: null });
    await p.api.receiving.confirm.mutate({ ...item(counted, invoice.lines[0]!.id, { productCode: "SA-TB2", unitsPerBox: 1, boxes: 22, total: 22 }), acceptDuplicate: false });
    await p.api.receiving.addItem.mutate({ batchId, fileId: null });
    const waiting = await p.api.receiving.createBatch.mutate({ name: "No invoice yet", invoiceId: null });
    await p.api.receiving.addItem.mutate({ batchId: waiting, fileId: null });

    const o = await p.api.reports.overview.query();
    expect(o.toReview.shown.map((i) => i.id)).toEqual([draft]);
    expect(o.uncounted.shown).toEqual([{ id: batchId, name: "Dock", items: 1 }]);
    expect(o.waitingForInvoice.shown).toEqual([{ id: waiting, name: "No invoice yet", items: 1 }]);
    expect(o.excess.shown.map((i) => i.invoiceNumber)).toEqual(["REP-1"]);
    expect(o.pending.shown.map((i) => i.invoiceNumber)).toEqual(["REP-2"]);

    expect(await p.api.reports.products.query()).toEqual([
      { productCode: "SA-TB2", description: "TRIANGLE 2HOLE", invoiceCount: 2, ordered: 25, received: 22, pending: 5, excess: 2 },
    ]);
  });

  it("builds PDF and Excel reports with the invoice and product photos, only for the team", async () => {
    const p = await signUp();
    const invoiceFile = (await p.upload(await photo(240), "invoice.jpg")).body.id;
    const id = await p.api.invoices.create.mutate({ fileId: invoiceFile });
    await p.api.invoices.confirm.mutate({ id, version: 1, supplier: "Autonics Automation India Pvt. Ltd.", invoiceNumber: "AUTO/26-27/3324", invoiceDate: "2026-12-16", lines: [{ productCode: "SA-TB2", description: "TRIANGLE 2HOLE ₹ “quoted”", orderedQty: 20 }] });
    const invoice = await p.api.invoices.get.query({ id });
    const batchId = await p.api.receiving.createBatch.mutate({ name: "Delivery 1", invoiceId: id });
    for (const shade of [20, 90]) {
      const photoId = await p.api.receiving.addItem.mutate({ batchId, fileId: (await p.upload(await photo(shade))).body.id });
      await p.api.receiving.confirm.mutate({ ...item(photoId, invoice.lines[0]!.id, { productCode: "SA-TB2", unitsPerBox: 1, boxes: 8, total: 8 }), acceptDuplicate: false });
    }

    const pdf = await p.request(`${base}/api/reports/invoices/${id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-disposition")).toContain("Stockroom AUTO-26-27-3324.pdf");
    const doc = await PDFDocument.load(new Uint8Array(await pdf.arrayBuffer()));
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(3);
    expect(doc.getTitle()).toBe("Receiving report AUTO/26-27/3324");

    const xlsx = await p.request(`${base}/api/reports/invoices/${id}/xlsx`);
    expect(xlsx.status).toBe(200);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(Buffer.from(await xlsx.arrayBuffer()) as never);
    expect(book.worksheets.map((w) => w.name)).toEqual(["Summary", "Products", "Invoice lines", "Receipts", "Invoice document"]);
    expect(book.getWorksheet("Receipts")!.getImages()).toHaveLength(2);
    expect(book.getWorksheet("Invoice document")!.getImages()).toHaveLength(1);
    expect(book.getWorksheet("Products")!.getRow(2).values).toEqual(expect.arrayContaining(["SA-TB2", 20, 16, 4, 0]));

    const summary = await p.request(`${base}/api/reports/summary.xlsx`);
    expect(summary.status).toBe(200);

    const stranger = await signUp();
    expect((await stranger.request(`${base}/api/reports/invoices/${id}/pdf`)).status).toBe(404);
    expect((await fetch(`${base}/api/reports/invoices/${id}/xlsx`)).status).toBe(401);
    expect((await p.request(`${base}/api/reports/invoices/${id}/docx`)).status).toBe(404);
  });
});

describe("with the database down", () => {
  it("answers clearly and gives away no connection details", async () => {
    const down = await startPython({ mongo: "mongodb://user:hunter2@127.0.0.1:1/?serverSelectionTimeoutMS=200", db: "x" });
    const url = down.url;
    expect((await fetch(`${url}/api/health`)).status).toBe(503);
    const body = await (await fetch(`${url}/api/rpc/auth.me`)).text();
    expect(body).toContain("Can't reach the database");
    expect(body).not.toMatch(/hunter2|127\.0\.0\.1|stack/);
    await down.stop();
  });
});
