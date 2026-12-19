import { initTRPC, TRPCError } from "@trpc/server";
import { MongoNetworkError, MongoServerError, MongoServerSelectionError, ObjectId } from "mongodb";
import { z, ZodError } from "zod";
import { isIsoDate } from "../shared/dates";
import type { Actor } from "./common";
import type { Collections } from "./db";
import * as auth from "./services/auth";
import * as invoices from "./services/invoices";
import * as receiving from "./services/receiving";
import * as reports from "./services/reports";
import * as stock from "./services/stock";
import * as warehouse from "./services/warehouse";
import * as challans from "./services/challans";
import * as intake from "./services/intake";
import * as suppliers from "./services/suppliers";
import * as training from "./services/training";
import type { LogoFetcher } from "./services/suppliers";
import type { FileStore } from "./services/files";

export interface Context {
  db: Collections;
  actor: Actor | null;
  token: string | undefined;
  ip: string;
  signupCode: string | null;
  files: FileStore;
  fetchLogo: LogoFetcher;
  setSession(token: string | null): void;
}

export function isConnectionProblem(error: unknown): boolean {
  return error instanceof MongoServerSelectionError || error instanceof MongoNetworkError;
}

export const STORAGE_FULL = "The database is full, so this wasn't saved. Ask whoever runs Stockroom to add storage.";

/** Atlas refuses writes once a cluster reaches its storage limit. */
export function isStorageFull(error: unknown): boolean {
  return error instanceof MongoServerError && /space quota/i.test(error.message);
}

/** What people see. Internal details stay in the server log. */
export function publicMessage(error: TRPCError): string {
  if (error.cause instanceof ZodError) {
    const issue = error.cause.issues[0];
    return issue ? issue.message : "Check the values and try again.";
  }
  if (isConnectionProblem(error.cause)) return "Can't reach the database right now. Try again in a moment.";
  if (isStorageFull(error.cause)) return STORAGE_FULL;
  if (error.code === "INTERNAL_SERVER_ERROR") return "Something went wrong on the server. Try again.";
  return error.message;
}

const t = initTRPC.context<Context>().create({
  errorFormatter: ({ shape, error }) => ({
    ...shape,
    message: publicMessage(error),
    data: { code: shape.data.code, httpStatus: shape.data.httpStatus },
  }),
});

const signedIn = t.procedure.use(({ ctx, next }) => {
  if (!ctx.actor) throw new TRPCError({ code: "UNAUTHORIZED", message: "Sign in to continue." });
  return next({ ctx: { ...ctx, actor: ctx.actor } });
});

/* ------------------------------------------------------------ validation */

const id = z
  .string()
  .regex(/^[a-f0-9]{24}$/, "That link isn't valid.")
  .transform((v) => new ObjectId(v));
const text = (label: string, max: number) => z.string().trim().max(max, `${label} is too long (${max} characters at most).`);
const quantity = (label: string) =>
  z.number({ error: `${label} must be a number.` }).nonnegative(`${label} can't be negative.`).max(10_000_000, `${label} is too large.`);

const email = z.string().trim().toLowerCase().max(200).pipe(z.email("Enter a valid email address."));

const invoiceInput = z.object({
  id,
  version: z.number().int(),
  supplier: text("Supplier", 200),
  invoiceNumber: text("Invoice number", 80),
  invoiceDate: z.string().refine(isIsoDate, "Enter a valid invoice date.").nullable(),
  lines: z
    .array(
      z.object({
        id: id.optional(),
        productCode: text("Product code", 80),
        description: text("Description", 300),
        orderedQty: quantity("Ordered quantity").nullable(),
      }),
    )
    .max(500, "An invoice can have 500 lines at most."),
});

const spot = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0).max(1), h: z.number().min(0).max(1) });
const itemInput = z.object({
  photoId: id,
  invoiceLineId: id.nullable(),
  productCode: text("Product code", 80),
  productName: text("Product name", 300),
  manufacturer: text("Manufacturer", 120),
  batchCode: text("Batch or lot code", 80),
  barcode: text("Barcode", 200),
  unitsPerBox: quantity("Units per box"),
  perBoxSource: z.enum(["printed", "assumed", "entered"]),
  boxes: quantity("Boxes").int("Boxes must be a whole number."),
  total: quantity("Total"),
  /** Boxes a person marked on the photo, when they corrected what was found. */
  marks: z.array(spot).max(500).nullable().default(null),
});

const ocrText = z.string().max(100_000);
const supplierKeyInput = z.string().regex(/^[a-z0-9]{1,80}$/, "That supplier link isn't valid.");

/* ---------------------------------------------------------------- routes */

export const appRouter = t.router({
  auth: t.router({
    me: t.procedure.query(({ ctx }) => ctx.actor && { name: ctx.actor.name, role: ctx.actor.role }),
    signup: t.procedure.query(({ ctx }) => ({ needsCode: ctx.signupCode !== null })),
    register: t.procedure
      .input(
        z.object({
          name: text("Name", 80).min(1, "Enter your name."),
          email,
          password: z.string().min(10, "Use a password with at least 10 characters.").max(200, "That password is too long."),
          teamName: text("Team name", 80),
          inviteCode: text("Invite code", 40),
          signupCode: text("Setup code", 200).default(""),
        }),
      )
      .mutation(async ({ ctx, input }) => ctx.setSession(await auth.register(ctx.db, input, ctx.signupCode, ctx.ip))),
    login: t.procedure
      .input(z.object({ email, password: z.string().max(200) }))
      .mutation(async ({ ctx, input }) => ctx.setSession(await auth.login(ctx.db, input, ctx.ip))),
    logout: t.procedure.mutation(async ({ ctx }) => {
      await auth.logout(ctx.db, ctx.token);
      ctx.setSession(null);
    }),
    account: signedIn.query(({ ctx }) => auth.account(ctx.db, ctx.actor)),
    replaceInviteCode: signedIn.mutation(({ ctx }) => auth.replaceInviteCode(ctx.db, ctx.actor)),
    /** Makes a new email key, replacing any old one. The key is returned this once only. */
    createEmailKey: signedIn.mutation(({ ctx }) => intake.createIntakeKey(ctx.db, ctx.actor)),
    turnOffEmail: signedIn.mutation(({ ctx }) => intake.removeIntakeKey(ctx.db, ctx.actor)),
  }),

  invoices: t.router({
    list: signedIn
      .input(z.object({ search: text("Search", 100) }))
      .query(({ ctx, input }) => invoices.listInvoices(ctx.db, ctx.actor, input.search)),
    get: signedIn.input(z.object({ id })).query(({ ctx, input }) => invoices.getInvoice(ctx.db, ctx.actor, input.id)),
    create: signedIn
      .input(z.object({ fileId: id.nullable() }))
      .mutation(({ ctx, input }) => invoices.createInvoice(ctx.db, ctx.actor, input.fileId)),
    applyReading: signedIn
      .input(
        z.object({
          id,
          replace: z.boolean(),
          text: z.object({ full: ocrText, header: ocrText.optional(), items: ocrText.optional(), codes: ocrText.optional(), heading: ocrText.optional() }),
        }),
      )
      .mutation(({ ctx, input }) => {
        const { full, header = "", items = "", codes = "", heading = "" } = input.text;
        return invoices.applyInvoiceReading(ctx.db, ctx.actor, input.id, { full, header, items, codes, heading }, input.replace);
      }),
    save: signedIn.input(invoiceInput).mutation(({ ctx, input }) => invoices.saveInvoice(ctx.db, ctx.actor, input, false)),
    confirm: signedIn.input(invoiceInput).mutation(({ ctx, input }) => invoices.saveInvoice(ctx.db, ctx.actor, input, true)),
    reopen: signedIn.input(z.object({ id })).mutation(({ ctx, input }) => invoices.reopenInvoice(ctx.db, ctx.actor, input.id)),
    discard: signedIn.input(z.object({ id })).mutation(({ ctx, input }) => invoices.discardInvoice(ctx.db, ctx.files, ctx.actor, input.id)),
  }),

  suppliers: t.router({
    list: signedIn.query(({ ctx }) => suppliers.listSuppliers(ctx.db, ctx.actor)),
    get: signedIn.input(z.object({ key: supplierKeyInput })).query(({ ctx, input }) => suppliers.getSupplier(ctx.db, ctx.actor, input.key)),
    setWebsite: signedIn
      .input(z.object({ key: supplierKeyInput, website: text("Website", 300) }))
      .mutation(({ ctx, input }) => suppliers.setWebsite(ctx.db, ctx.actor, input.key, input.website, ctx.fetchLogo)),
    setLogo: signedIn
      .input(z.object({ key: supplierKeyInput, fileId: z.string().regex(/^[a-f0-9]{24}$/, "That upload isn't valid.") }))
      .mutation(({ ctx, input }) => suppliers.setLogoFromFile(ctx.db, ctx.files, ctx.actor, input.key, input.fileId)),
    removeLogo: signedIn.input(z.object({ key: supplierKeyInput })).mutation(({ ctx, input }) => suppliers.removeLogo(ctx.db, ctx.actor, input.key)),
  }),

  stock: t.router({
    list: signedIn.query(({ ctx }) => stock.listStock(ctx.db, ctx.actor)),
    product: signedIn.input(z.object({ key: z.string().min(1).max(400) })).query(({ ctx, input }) => stock.productStock(ctx.db, ctx.actor, input.key)),
    check: signedIn.query(({ ctx }) => stock.checkStock(ctx.db, ctx.actor)),
    fix: signedIn.mutation(({ ctx }) => stock.fixStock(ctx.db, ctx.actor)),
    layout: signedIn.query(({ ctx }) => warehouse.layoutSummary(ctx.db, ctx.actor)),
  }),

  challans: t.router({
    list: signedIn.query(({ ctx }) => challans.listChallans(ctx.db, ctx.actor)),
    get: signedIn.input(z.object({ id })).query(({ ctx, input }) => challans.getChallan(ctx.db, ctx.actor, input.id)),
  }),

  reports: t.router({
    overview: signedIn.query(({ ctx }) => reports.overview(ctx.db, ctx.actor)),
    products: signedIn.query(({ ctx }) => reports.products(ctx.db, ctx.actor)),
    training: signedIn.query(({ ctx }) => training.trainingStats(ctx.db, ctx.actor)),
  }),

  receiving: t.router({
    batches: signedIn
      .input(z.object({ invoiceId: id.nullable() }))
      .query(({ ctx, input }) => receiving.listBatches(ctx.db, ctx.actor, input.invoiceId)),
    batch: signedIn.input(z.object({ id })).query(({ ctx, input }) => receiving.getBatch(ctx.db, ctx.actor, input.id)),
    createBatch: signedIn
      .input(z.object({ name: text("Batch name", 80).min(1, "Give the batch a name."), invoiceId: id.nullable() }))
      .mutation(({ ctx, input }) => receiving.createBatch(ctx.db, ctx.actor, input.name, input.invoiceId)),
    linkBatch: signedIn
      .input(z.object({ batchId: id, invoiceId: id.nullable() }))
      .mutation(({ ctx, input }) => receiving.linkBatch(ctx.db, ctx.actor, input.batchId, input.invoiceId)),
    addItem: signedIn
      .input(z.object({ batchId: id, fileId: id.nullable() }))
      .mutation(({ ctx, input }) => receiving.addPhoto(ctx.db, ctx.actor, input.batchId, input.fileId)),
    applyReading: signedIn
      .input(
        z.object({
          photoId: id,
          text: ocrText,
          barcode: text("Barcode", 200),
          boxesSeen: z
            .object({
              count: z.number().int().min(2).max(500),
              by: z.enum(["labels", "qr", "text"]),
              spots: z.array(spot).max(500).default([]),
              turns: z.number().int().min(0).max(3).default(0),
            })
            .nullable()
            .default(null),
        }),
      )
      .mutation(({ ctx, input }) =>
        receiving.applyLabelReading(ctx.db, ctx.actor, input.photoId, input.text, input.barcode, input.boxesSeen),
      ),
    saveItem: signedIn.input(itemInput).mutation(({ ctx, input }) => receiving.saveItem(ctx.db, ctx.actor, input)),
    discardItem: signedIn.input(z.object({ photoId: id })).mutation(({ ctx, input }) => receiving.discardItem(ctx.db, ctx.actor, input.photoId)),
    confirm: signedIn
      .input(itemInput.extend({ acceptDuplicate: z.boolean() }))
      .mutation(({ ctx, input: { acceptDuplicate, ...item } }) => receiving.confirmReceipt(ctx.db, ctx.actor, item, acceptDuplicate)),
    void: signedIn
      .input(z.object({ photoId: id, reason: text("Reason", 300).min(1, "Say why you're undoing this receipt.") }))
      .mutation(({ ctx, input }) => receiving.voidReceipt(ctx.db, ctx.actor, input.photoId, input.reason)),
  }),
});

export type AppRouter = typeof appRouter;
