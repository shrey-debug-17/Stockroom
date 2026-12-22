import { resize } from "./ocr/image";

/**
 * Box photos are made smaller on the phone before upload: a phone camera's 12-megapixel,
 * 3 MB photo becomes about 2000 pixels on its long side and a few hundred KB. That is still
 * sharp enough to read a carton label, and uploads faster on a weak warehouse signal.
 * Anything that can't be decoded here is sent as it is, and the server decides.
 */
const LONG_SIDE = 2000;
const QUALITY = 0.82;
/** Invoices are kept for good and have small print, so they stay larger. The reader uses no more than this. */
export const INVOICE_SIDE = 3200;

export async function shrinkPhoto(file: File, longSide = LONG_SIDE): Promise<File> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return file;
  try {
    // Turned upright from the camera's orientation tag, so the photo is stored as seen.
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, longSide / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 800_000) {
      bitmap.close();
      return file;
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const context = canvas.getContext("2d");
    if (!context) return file;
    resize(context, bitmap, [0, 0, bitmap.width, bitmap.height], canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", QUALITY));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;
  }
}
