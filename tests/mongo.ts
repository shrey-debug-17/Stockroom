import { randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    mongo: { uri: string; db: string } | null;
  }
}

/**
 * Gives the API tests a real MongoDB: TEST_MONGODB_URI if set, otherwise a temporary local one.
 * TEST_MONGODB_URI must point at a replica set (Atlas is one), since stock uses transactions.
 * MONGODB_URI is never used, and the randomly named database is dropped afterwards.
 */
export default async function setup(project: TestProject) {
  const db = `stockroom_test_${randomBytes(6).toString("hex")}`;
  let uri = process.env.TEST_MONGODB_URI;
  let stopServer = async () => {};
  if (!uri) {
    try {
      // A one-member replica set, because stock changes run as transactions.
      const { MongoMemoryReplSet } = await import("mongodb-memory-server-core");
      const server = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
      uri = server.getUri();
      stopServer = async () => void (await server.stop());
    } catch (error) {
      console.warn(`\nMongoDB API tests SKIPPED: no TEST_MONGODB_URI, and a temporary server couldn't start (${(error as Error).name}).\n`);
      project.provide("mongo", null);
      return;
    }
  }
  project.provide("mongo", { uri, db });
  return async () => {
    const client = await MongoClient.connect(uri);
    await client.db(db).dropDatabase();
    await client.close();
    await stopServer();
  };
}
