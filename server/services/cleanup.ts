import type { Collections } from "../db";
import type { FileStore } from "./files";

/**
 * Box photos are only needed while an item is being counted, so their contents are deleted to
 * keep the free database under its size limit. A photo goes 72 hours after upload, or once its
 * item is confirmed or removed, whichever is later. Invoice files are kept: they are the record
 * of what was billed. Uploads nothing refers to (such as an uploaded logo's original) go after
 * 72 hours too.
 *
 * Only the contents are deleted. The file record stays, so the duplicate-photo check and the
 * history still work, and the app shows that the photo was deleted rather than a broken image.
 */
export const KEEP_PHOTOS_FOR_MS = 72 * 60 * 60 * 1000;

/**
 * While true, photos whose box count a person corrected by hand are never deleted: they are the
 * training data for a box-detection model (Team page, Box-count training data). Set it to false
 * to delete them after 72 hours like every other counted photo.
 */
export const KEEP_CORRECTED_PHOTOS = true;

export async function removeOldPhotos(db: Collections, store: FileStore, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - KEEP_PHOTOS_FOR_MS);
  const old = await db.files
    .find({ removedAt: { $exists: false }, "uploaded.at": { $lte: cutoff } }, { projection: { _id: 1, storageKey: 1 } })
    .limit(500)
    .toArray();
  if (old.length === 0) return 0;
  const ids = old.map((f) => f._id);
  const [invoices, photos] = await Promise.all([
    db.invoices.find({ fileId: { $in: ids } }, { projection: { fileId: 1 } }).toArray(),
    db.photos.find({ fileId: { $in: ids } }, { projection: { _id: 1, fileId: 1, state: 1, seedKey: 1, "boxesSeen.by": 1 } }).toArray(),
  ]);
  const confirmed = new Set(
    (await db.receipts.find({ photoId: { $in: photos.map((p) => p._id) }, status: "confirmed" }, { projection: { photoId: 1 } }).toArray()).map((r) =>
      r.photoId.toHexString(),
    ),
  );
  const keep = new Set<string>();
  for (const i of invoices) if (i.fileId) keep.add(i.fileId.toHexString());
  for (const p of photos) {
    const done = p.state === "discarded" || confirmed.has(p._id.toHexString());
    const corrected = KEEP_CORRECTED_PHOTOS && p.boxesSeen?.by === "marked" && p.state !== "discarded";
    if (!done || p.seedKey !== undefined || corrected) keep.add(p.fileId!.toHexString());
  }

  let removed = 0;
  for (const file of old) {
    if (keep.has(file._id.toHexString())) continue;
    // Marked first: if the delete fails, nothing points at missing contents, and a later run
    // can't half-delete it again. The contents are then removed.
    const marked = await db.files.updateOne({ _id: file._id, removedAt: { $exists: false } }, { $set: { removedAt: now } });
    if (marked.modifiedCount === 0) continue;
    await store.remove(file.storageKey).catch((error: Error) => console.error(`Couldn't delete a photo's contents: ${error.message}`));
    removed++;
  }
  return removed;
}

/** Runs the clean-up now and then every hour while the server is up. */
export function scheduleCleanup(db: () => Promise<Collections>, store: FileStore): () => void {
  const run = () =>
    db()
      .then((c) => removeOldPhotos(c, store))
      .then((n) => n > 0 && console.log(`Deleted ${n} box ${n === 1 ? "photo" : "photos"} older than 72 hours to save space.`))
      .catch((error: Error) => console.error(`Photo clean-up failed: ${error.message}`));
  void run();
  const timer = setInterval(run, 60 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
