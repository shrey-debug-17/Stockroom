import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { TRPCError } from "@trpc/server";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import { ObjectId } from "mongodb";
import type { Database } from "./db";
import { appRouter, isConnectionProblem, isStorageFull, STORAGE_FULL, type Context } from "./router";
import { actorFromToken, SESSION_DAYS } from "./services/auth";
import { invoicePdf, invoiceWorkbook, reportName, summaryWorkbook } from "./services/documents";
import { readFileFor, saveFile, type FileStore } from "./services/files";
import { receiveInvoice, teamForKey } from "./services/intake";
import { invoiceReport } from "./services/reports";
import { googleFavicon, logoBytes, type LogoFetcher } from "./services/suppliers";
import { trainingZip } from "./services/training";
import { importLayout, layoutWorkbook } from "./services/warehouse";
import { importRegister } from "./services/challans";

export interface AppOptions {
  database: Database;
  files: FileStore;
  production: boolean;
  cookieSecure: boolean;
  /** When set, starting a new team needs this code. Teammates still join with their invite code. */
  signupCode?: string | null;
  /** Where company logos come from. Replaced in tests, which have no internet. */
  fetchLogo?: LogoFetcher;
  /**
   * How many proxies sit in front of the app (Render has one). Their forwarded headers then give
   * each visitor's real address, which the limits on wrong passwords and codes depend on.
   */
  trustProxy?: number;
  /** Public address, only needed behind a proxy that changes the Host header. */
  appOrigin?: string | null;
}

const COOKIE = "stockroom_session";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const MAX_UPLOAD = "25mb";

function sessionToken(req: Request): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === COOKIE && value) return value;
  }
  return undefined;
}

export function createApp(options: AppOptions) {
  const { database, files } = options;
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", options.trustProxy ?? 0);
  app.use(
    helmet({
      // The development server injects inline scripts, so the policy applies to real builds.
      contentSecurityPolicy: options.production && {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
          workerSrc: ["'self'", "blob:"],
          connectSrc: ["'self'", "blob:", "data:"],
          imgSrc: ["'self'", "blob:", "data:"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          fontSrc: ["'self'", "data:"],
          objectSrc: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
    }),
  );

  app.use("/api", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    const origin = req.headers.origin;
    if (req.method !== "GET" && req.method !== "HEAD" && origin) {
      const allowed = options.appOrigin ? origin === options.appOrigin : hostOf(origin) === req.headers.host;
      if (!allowed) return void res.status(403).json({ message: "This request came from another site and was blocked." });
    }
    next();
  });

  app.get("/api/health", async (_req, res) => {
    try {
      await database.ready();
      await database.ping();
      res.json({ ok: true, database: "connected" });
    } catch {
      res.status(503).json({ ok: false, database: "unreachable" });
    }
  });

  // Invoices sent in by the mailbox script. It signs in with the team's email key, not a cookie,
  // and sends no Origin header, so the same-site check above lets it through.
  app.post("/api/intake/invoices", async (req, res, next) => {
    const db = await database.ready();
    const key = /^Bearer (.+)$/.exec(req.get("authorization") ?? "")?.[1] ?? "";
    const team = await teamForKey(db, key);
    if (!team) return void res.status(401).json({ message: "This email key isn't valid. Make a new one on the Team page." });
    res.locals.intake = { db, team };
    next();
  }, express.raw({ type: () => true, limit: MAX_UPLOAD }), async (req, res) => {
    const { db, team } = res.locals.intake;
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const header = (name: string, max: number) => {
      try {
        return decodeURIComponent(req.get(name) ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
      } catch {
        return "";
      }
    };
    const mailKey = header("x-mail-id", 200);
    if (!mailKey) return void res.status(400).json({ message: "The mail's id is missing." });
    const sent = new Date(header("x-mail-date", 40));
    const result = await receiveInvoice(db, files, team, bytes, {
      mailKey,
      from: header("x-mail-from", 200),
      subject: header("x-mail-subject", 300),
      sentAt: Number.isNaN(sent.getTime()) ? null : sent,
      fileName: header("x-file-name", 200) || "invoice.pdf",
      trusted: header("x-mail-trusted", 5) === "1",
    });
    res.status(result.status === "created" ? 201 : result.status === "duplicate" ? 200 : 422).json(result);
  });

  app.post("/api/files", async (req, res, next) => {
    // Check who is asking before accepting a large body.
    const db = await database.ready();
    const actor = await actorFromToken(db, sessionToken(req));
    if (!actor) return void res.status(401).json({ message: "Sign in to continue." });
    res.locals.upload = { db, actor };
    next();
  }, express.raw({ type: () => true, limit: MAX_UPLOAD }), async (req, res) => {
    const { db, actor } = res.locals.upload;
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    let name = "upload";
    try {
      name = decodeURIComponent(req.get("x-file-name") ?? name);
    } catch {
      // A badly encoded name is not worth losing the upload over.
    }
    res.status(201).json(await saveFile(db, files, actor, bytes, name));
  });

  app.get("/api/files/:id", async (req, res) => {
    const db = await database.ready();
    const actor = await actorFromToken(db, sessionToken(req));
    if (!actor) return void res.status(401).json({ message: "Sign in to continue." });
    const file = await readFileFor(db, files, actor, req.params.id);
    if (!file) return void res.status(404).json({ message: "File not found." });
    res.setHeader("Content-Type", file.mime);
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.send(file.bytes);
  });

  // Reports are built on request from live data, so they are never cached.
  const download = (res: Response, bytes: Buffer, type: string, name: string) => {
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Disposition", `attachment; filename="${name.replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.send(bytes);
  };
  const signedIn = async (req: Request, res: Response) => {
    const db = await database.ready();
    const actor = await actorFromToken(db, sessionToken(req));
    if (!actor) res.status(401).json({ message: "Sign in to continue." });
    return actor && { db, actor };
  };
  app.get("/api/reports/invoices/:id/:format", async (req, res) => {
    const who = await signedIn(req, res);
    if (!who) return;
    const format = req.params.format;
    if ((format !== "pdf" && format !== "xlsx") || !ObjectId.isValid(req.params.id)) return void res.status(404).json({ message: "Not found." });
    const report = await invoiceReport(who.db, who.actor, new ObjectId(req.params.id));
    if (format === "pdf") download(res, await invoicePdf(who.db, files, who.actor, report), "application/pdf", reportName(report.invoice.invoiceNumber, "pdf"));
    else download(res, await invoiceWorkbook(who.db, files, who.actor, report), XLSX, reportName(report.invoice.invoiceNumber, "xlsx"));
  });
  app.get("/api/training/boxes.zip", async (req, res) => {
    const who = await signedIn(req, res);
    if (!who) return;
    if (who.actor.role !== "owner") return void res.status(403).json({ message: "Only the team owner can download the training data." });
    const { zip, count } = await trainingZip(who.db, files, who.actor);
    if (count === 0) return void res.status(404).json({ message: "No photo with a hand-corrected box count is stored yet." });
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="stockroom-box-training-${new Date().toISOString().slice(0, 10)}.zip"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(zip);
  });

  app.get("/api/suppliers/:key/logo", async (req, res) => {
    const who = await signedIn(req, res);
    if (!who) return;
    const png = /^[a-z0-9]{1,80}$/.test(req.params.key) ? await logoBytes(who.db, who.actor, req.params.key) : null;
    if (!png) return void res.status(404).json({ message: "No logo." });
    // The address changes with every new logo, so a browser may keep this one.
    res.setHeader("Cache-Control", "private, max-age=604800, immutable");
    res.setHeader("Content-Type", "image/png");
    res.send(png);
  });
  // The 3D view's rack layout, as an Excel file the owner downloads, edits and uploads again.
  app.get("/api/warehouse/layout.xlsx", async (req, res) => {
    const who = await signedIn(req, res);
    if (!who) return;
    if (who.actor.role !== "owner") return void res.status(403).json({ message: "Only the team owner can download the warehouse layout." });
    download(res, await layoutWorkbook(who.db, who.actor), XLSX, `Stockroom warehouse layout ${new Date().toISOString().slice(0, 10)}.xlsx`);
  });
  app.post(
    "/api/warehouse/layout.xlsx",
    async (req, res, next) => {
      const who = await signedIn(req, res);
      if (!who) return;
      if (who.actor.role !== "owner") return void res.status(403).json({ message: "Only the team owner can change the warehouse layout." });
      res.locals.who = who;
      next();
    },
    express.raw({ type: () => true, limit: "2mb" }),
    async (req, res) => {
      const { db, actor } = res.locals.who;
      let name = "layout.xlsx";
      try {
        name = decodeURIComponent(req.get("x-file-name") ?? name);
      } catch {
        // Keep the default name.
      }
      try {
        res.json(await importLayout(db, actor, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), name));
      } catch (error) {
        if (error instanceof TRPCError && error.code !== "INTERNAL_SERVER_ERROR") return void res.status(error.code === "FORBIDDEN" ? 403 : 400).json({ message: error.message });
        throw error;
      }
    },
  );
  // The challan register finance keeps in Excel. Uploading it takes sent-out goods out of stock.
  app.post(
    "/api/challans/register",
    async (req, res, next) => {
      const who = await signedIn(req, res);
      if (!who) return;
      res.locals.who = who;
      next();
    },
    express.raw({ type: () => true, limit: "10mb" }),
    async (req, res) => {
      const { db, actor } = res.locals.who;
      let name = "challans.xlsx";
      try {
        name = decodeURIComponent(req.get("x-file-name") ?? name);
      } catch {
        // Keep the default name.
      }
      res.json(await importRegister(db, actor, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), name));
    },
  );
  app.get("/api/reports/summary.xlsx", async (req, res) => {
    const who = await signedIn(req, res);
    if (!who) return;
    download(res, await summaryWorkbook(who.db, who.actor), XLSX, `Stockroom summary ${new Date().toISOString().slice(0, 10)}.xlsx`);
  });

  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      maxBodySize: 2 * 1024 * 1024,
      createContext: async ({ req, res }): Promise<Context> => {
        const db = await database.ready().catch((cause: unknown) => {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause });
        });
        const token = sessionToken(req);
        return {
          db,
          token,
          actor: await actorFromToken(db, token),
          ip: req.ip ?? "",
          signupCode: options.signupCode ?? null,
          files,
          fetchLogo: options.fetchLogo ?? googleFavicon,
          setSession(value) {
            const base = { httpOnly: true, sameSite: "lax", secure: options.cookieSecure, path: "/" } as const;
            if (value) res.cookie(COOKIE, value, { ...base, maxAge: SESSION_DAYS * 86_400_000 });
            else res.clearCookie(COOKIE, base);
          },
        };
      },
      onError: ({ error, path }) => {
        if (error.code === "INTERNAL_SERVER_ERROR") logFailure(path ?? "api", error.cause ?? error);
      },
    }),
  );

  app.use("/api", (_req, res) => void res.status(404).json({ message: "Not found." }));
  return app;
}

/** Registered last, after the page routes, so it catches everything. */
export function handleErrors(error: unknown, req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) return next(error);
  const status = (error as { status?: number }).status;
  if (error instanceof TRPCError && error.code === "BAD_REQUEST") return void res.status(400).json({ message: error.message });
  if (error instanceof TRPCError && error.code === "NOT_FOUND") return void res.status(404).json({ message: error.message });
  if (status === 413) {
    const limit = req.path.startsWith("/api/warehouse/")
      ? "2 MB. A layout file is much smaller; check you chose the right one"
      : req.path.startsWith("/api/challans/")
        ? "10 MB. Save the register without pictures, or upload one year at a time"
        : "25 MB. Use a smaller one";
    return void res.status(413).json({ message: `That file is larger than ${limit}.` });
  }
  if (status && status >= 400 && status < 500) return void res.status(status).json({ message: "That request couldn't be read." });
  if (isStorageFull(error)) return void res.status(507).json({ message: STORAGE_FULL });
  logFailure(`${req.method} ${req.path}`, error);
  if (isConnectionProblem(error)) return void res.status(503).json({ message: "Can't reach the database right now. Try again in a moment." });
  res.status(500).json({ message: "Something went wrong on the server. Try again." });
}

/** Logs what failed and where, without request bodies, customer data or connection strings. */
function logFailure(where: string, error: unknown): void {
  const e = error instanceof Error ? error : new Error("Unknown error");
  const message = isConnectionProblem(e) ? "database unreachable" : e.message.replace(/mongodb(\+srv)?:\/\/\S+/g, "mongodb://[hidden]");
  console.error(`[stockroom] ${where}: ${e.name}: ${message}`);
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}
