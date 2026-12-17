import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { ObjectId, type GridFSBucket } from "mongodb";
import { invalid, stamp, type Actor } from "../common";
import type { Collections, FileDoc } from "../db";

/** Where the raw bytes live. Implement this for S3, R2 or Azure Blob to move off local disk. */
export interface FileStore {
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** Deletes the contents. Deleting contents that are already gone is not an error. */
  remove(key: string): Promise<void>;
}

/** A private folder outside anything the web server serves. */
export function localFileStore(root: string): FileStore {
  const resolve = (key: string) => {
    if (!/^[a-f0-9]{24}\/[a-f0-9-]{36}$/.test(key)) throw new Error("Invalid storage key");
    return path.join(root, key);
  };
  return {
    async put(key, bytes) {
      const target = resolve(key);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
    },
    get: (key) => readFile(resolve(key)),
    remove: (key) => rm(resolve(key), { force: true }),
  };
}

/**
 * Keeps file contents in MongoDB, for hosts that wipe their disk on every restart. Contents are
 * only reachable through the signed-in, team-checked file route, the same as on disk.
 */
export function mongoFileStore(bucket: () => GridFSBucket): FileStore {
  return {
    async put(key, bytes) {
      await pipeline([bytes], bucket().openUploadStream(key));
    },
    async get(key) {
      const parts: Buffer[] = [];
      for await (const part of bucket().openDownloadStreamByName(key)) parts.push(part as Buffer);
      return Buffer.concat(parts);
    },
    async remove(key) {
      for (const file of await bucket().find({ filename: key }, { projection: { _id: 1 } }).toArray()) {
        await bucket().delete(file._id).catch(() => undefined); // Already gone.
      }
    },
  };
}

/** Decided from the bytes themselves; the browser's claim about the type is not trusted. */
export function sniff(bytes: Buffer): string | null {
  const ascii = (from: number, to: number) => bytes.subarray(from, to).toString("latin1");
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 1024).includes("%PDF-")) return "application/pdf";
  return null;
}

export async function saveFile(db: Collections, store: FileStore, actor: Actor, bytes: Buffer, originalName: string) {
  if (bytes.length === 0) throw invalid("That file is empty.");
  const mime = sniff(bytes);
  if (!mime) throw invalid("Use a JPEG, PNG, WebP or PDF file. iPhone HEIC photos need to be saved as JPEG first.");
  const file: FileDoc = {
    _id: new ObjectId(),
    teamId: actor.teamId,
    storageKey: `${actor.teamId.toHexString()}/${randomUUID()}`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    mime,
    size: bytes.length,
    originalName: originalName.replace(/[\u0000-\u001f]/g, "").slice(0, 200),
    uploaded: stamp(actor),
  };
  await store.put(file.storageKey, bytes);
  await db.files.insertOne(file);
  return { id: file._id.toHexString(), mime };
}

export async function readFileFor(db: Collections, store: FileStore, actor: Actor, id: string) {
  const file = ObjectId.isValid(id) ? await db.files.findOne({ _id: new ObjectId(id), teamId: actor.teamId }) : null;
  if (!file || file.removedAt) return null;
  return { mime: file.mime, bytes: await store.get(file.storageKey) };
}
