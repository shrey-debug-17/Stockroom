import path from "node:path";
import express from "express";
import { createApp, handleErrors } from "./app";
import { createDatabase } from "./db";
import { loadEnv } from "./env";
import { scheduleCleanup } from "./services/cleanup";
import { localFileStore, mongoFileStore } from "./services/files";
import { addEarlierReceipts } from "./services/stock";
import { upgradeStock } from "./services/upgrade";

async function main() {
  const env = loadEnv();
  const database = createDatabase(env.mongoUri, env.mongoDb);
  const files = env.fileStore === "mongodb" ? mongoFileStore(database.fileBucket) : localFileStore(env.storageDir);
  const app = createApp({ ...env, database, files });

  if (env.production) {
    const client = path.resolve("dist/client");
    app.use("/assets", express.static(path.join(client, "assets"), { immutable: true, maxAge: "1y", fallthrough: false }));
    app.use(express.static(client));
    app.use((_req, res) => res.sendFile(path.join(client, "index.html")));
  } else {
    const { createServer } = await import("vite");
    const vite = await createServer({ server: { middlewareMode: true }, appType: "spa" });
    app.use(vite.middlewares);
  }
  app.use(handleErrors);

  const server = app.listen(env.port, () => console.log(`Stockroom is running at http://localhost:${env.port}`));
  server.on("error", (error: NodeJS.ErrnoException) => {
    console.error(error.code === "EADDRINUSE" ? `Port ${env.port} is already in use. Set another PORT in .env.` : error.message);
    process.exit(1);
  });

  if (env.production && !env.signupCode) console.warn("SIGNUP_CODE is not set, so anyone who finds this address can start their own team on it.");

  // The app still starts if the database is down; requests answer 503 and reconnect on their own.
  database.ready().then(
    (db) => {
      console.log(`Connected to MongoDB, database "${env.mongoDb}"`);
      scheduleCleanup(() => database.ready(), files);
      // Stock built with older rules is rebuilt once; then receipts not yet in stock are added.
      upgradeStock(db)
        .then((rebuilt) => {
          for (const r of rebuilt) console.log(`Stock rebuilt from ${r}.`);
          return addEarlierReceipts(db);
        })
        .then(
          ({ added, removed }) => (added || removed) && console.log(`Stock: added ${added} earlier receipts, took out ${removed} undone ones.`),
          (error: Error) => console.error(`Stock couldn't be brought up to date: ${error.message}`),
        );
    },
    () => console.error("Can't reach MongoDB yet. Check MONGODB_URI and, on Atlas, that your IP address is allowed."),
  );

  const stop = () => server.close(() => void database.close().finally(() => process.exit(0)));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
