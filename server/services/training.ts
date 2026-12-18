import JSZip from "jszip";
import sharp from "sharp";
import type { Actor } from "../common";
import type { Collections, PhotoDoc } from "../db";
import { KEEP_CORRECTED_PHOTOS } from "./cleanup";
import type { FileStore } from "./files";

/**
 * Photos whose box count a person corrected by hand, with the boxes they marked, exported in the
 * YOLO format a detection model trains on. See training/README.md.
 */
async function correctedPhotos(db: Collections, actor: Actor) {
  const photos = (await db.photos
    .find({ teamId: actor.teamId, "boxesSeen.by": "marked", state: { $ne: "discarded" }, fileId: { $ne: null } })
    .sort({ _id: 1 })
    .toArray()) as PhotoDoc[];
  const files = await db.files
    .find({ teamId: actor.teamId, _id: { $in: photos.map((p) => p.fileId!) } }, { projection: { _id: 1, storageKey: 1, removedAt: 1 } })
    .toArray();
  const byId = new Map(files.map((f) => [f._id.toHexString(), f]));
  return photos.flatMap((photo) => {
    const file = byId.get(photo.fileId!.toHexString());
    return file && !file.removedAt ? [{ photo, storageKey: file.storageKey }] : [];
  });
}

export async function trainingStats(db: Collections, actor: Actor) {
  const marked = await db.photos.countDocuments({ teamId: actor.teamId, "boxesSeen.by": "marked", state: { $ne: "discarded" } });
  const stored = (await correctedPhotos(db, actor)).length;
  return { marked, stored, keptForTraining: KEEP_CORRECTED_PHOTOS };
}

const csv = (value: string | number) => {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export async function trainingZip(db: Collections, store: FileStore, actor: Actor): Promise<{ zip: Buffer; count: number }> {
  const zip = new JSZip();
  const rows = [["photo_id", "image", "boxes_marked", "boxes_found_by_app", "found_by", "product_code", "uploaded_at"].join(",")];
  let count = 0;
  for (const { photo, storageKey } of await correctedPhotos(db, actor)) {
    let image: Buffer;
    try {
      // Turned upright as people see it, which is how the marks were drawn.
      image = await sharp(await store.get(storageKey), { failOn: "none" }).rotate().jpeg({ quality: 92 }).toBuffer();
    } catch {
      continue; // Unreadable or already deleted: left out.
    }
    const id = photo._id.toHexString();
    const marks = photo.boxesSeen?.spots ?? [];
    // One class, 0 = carton label: centre x, centre y, width, height, all 0 to 1.
    const labels = marks.map((m) => [0, m.x + m.w / 2, m.y + m.h / 2, m.w, m.h].map((v, i) => (i === 0 ? v : v.toFixed(6))).join(" "));
    zip.file(`images/${id}.jpg`, image);
    zip.file(`labels/${id}.txt`, labels.join("\n") + (labels.length ? "\n" : ""));
    rows.push(
      [id, `images/${id}.jpg`, marks.length, photo.autoSeen?.count ?? "", photo.autoSeen?.by ?? "", photo.productCode ?? "", photo.fileId!.getTimestamp().toISOString()]
        .map(csv)
        .join(","),
    );
    count++;
  }
  zip.file("photos.csv", rows.join("\n") + "\n");
  zip.file("classes.txt", "label\n");
  zip.file(
    "README.txt",
    "Stockroom box-count training data.\nimages/: photos whose box count a person corrected. labels/: the boxes they marked, YOLO format (class cx cy w h, 0 to 1).\nphotos.csv: the marked count and what the app found by itself, to compare a trained model with the app.\nTrain with the training/ folder in the Stockroom repository.\n",
  );
  return { zip: await zip.generateAsync({ type: "nodebuffer", compression: "STORE" }), count };
}
