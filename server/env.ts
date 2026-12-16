import "dotenv/config";
import path from "node:path";
import { z } from "zod";

const flag = z.enum(["true", "false"]).transform((v) => v === "true");
const blankAsUnset = (v: unknown) => (v === "" ? undefined : v);

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.preprocess(blankAsUnset, z.coerce.number().int().min(1).max(65535).default(3000)),
  MONGODB_URI: z
    .string({ error: "is missing. Copy .env.example to .env and add your MongoDB connection string." })
    .regex(/^mongodb(\+srv)?:\/\//, "must start with mongodb:// or mongodb+srv://"),
  MONGODB_DB: z.preprocess(blankAsUnset, z.string().default("stockroom")),
  STORAGE_DIR: z.preprocess(blankAsUnset, z.string().default("./storage")),
  FILE_STORE: z.preprocess(blankAsUnset, z.enum(["disk", "mongodb"]).default("disk")),
  SIGNUP_CODE: z.preprocess(blankAsUnset, z.string().trim().min(8, "must have at least 8 characters").optional()),
  COOKIE_SECURE: z.preprocess(blankAsUnset, flag.optional()),
  APP_ORIGIN: z.preprocess(blankAsUnset, z.url().optional()),
  TRUST_PROXY: z.preprocess(blankAsUnset, z.coerce.number().int().min(0).max(5).optional()),
});

export function loadEnv() {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    // Names and rules only: the value of a secret must never reach the log.
    const problems = parsed.error.issues.map((i) => `  ${i.path.join(".")} ${i.message}`).join("\n");
    throw new Error(`Configuration problem:\n${problems}`);
  }
  const env = parsed.data;
  return {
    production: env.NODE_ENV === "production",
    port: env.PORT,
    mongoUri: env.MONGODB_URI,
    mongoDb: env.MONGODB_DB,
    storageDir: path.resolve(env.STORAGE_DIR),
    fileStore: env.FILE_STORE,
    signupCode: env.SIGNUP_CODE ?? null,
    cookieSecure: env.COOKIE_SECURE ?? env.NODE_ENV === "production",
    // Production is expected behind one HTTPS proxy, as on Render.
    trustProxy: env.TRUST_PROXY ?? (env.NODE_ENV === "production" ? 1 : 0),
    appOrigin: env.APP_ORIGIN ? new URL(env.APP_ORIGIN).origin : null,
  };
}
