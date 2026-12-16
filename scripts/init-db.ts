// Creates the indexes and checks the connection. The app also does this when it starts.
import { createDatabase } from "../server/db";
import { loadEnv } from "../server/env";

try {
  const env = loadEnv();
  const database = createDatabase(env.mongoUri, env.mongoDb);
  try {
    const collections = await database.ready();
    for (const collection of Object.values(collections)) {
      const indexes = await collection.indexes();
      console.log(`${collection.collectionName}: ${indexes.length} indexes`);
    }
    console.log(`Database "${env.mongoDb}" is ready.`);
  } finally {
    await database.close();
  }
} catch (error) {
  const message = (error as Error).message;
  console.error(message.startsWith("Configuration") ? message : "Can't reach MongoDB. Check MONGODB_URI and, on Atlas, that your IP address is allowed.");
  process.exit(1);
}
