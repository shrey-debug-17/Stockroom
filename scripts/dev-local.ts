// Runs the app with its own MongoDB on this computer, for trying Stockroom without an Atlas
// account. Data is kept in .data/ between runs. The first run downloads MongoDB (about 100 MB or more).
import { mkdirSync } from "node:fs";
import path from "node:path";
import { MongoMemoryReplSet } from "mongodb-memory-server-core";

const dbPath = path.resolve(".data/mongo");
mkdirSync(dbPath, { recursive: true });
console.log("Starting a local MongoDB. The first time, this downloads it and can take a few minutes.");

// A one-member replica set, because stock changes run as transactions.
const mongo = await MongoMemoryReplSet.create({
  replSet: { count: 1, storageEngine: "wiredTiger" },
  instanceOpts: [{ dbPath }],
  binary: { downloadDir: path.resolve(".data/mongodb-binaries") },
});
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = "stockroom";
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void mongo.stop({ doCleanup: false }));
}
await import("../server/index");
