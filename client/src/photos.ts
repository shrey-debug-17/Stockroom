import type { SyntheticEvent } from "react";
import { uploadFile } from "./api";
import { shrinkPhoto } from "./shrinkPhoto";

/**
 * Photos of boxes and products. A card shows a small copy of about 1000 pixels, which is a fifth
 * or less of the download, and the original only comes when someone zooms in. A photo taken on
 * this device is shown from it, so nobody downloads what they have just sent.
 */
const taken = new Map<string, string>();
const KEPT = 30;

export async function uploadPhoto(file: File): Promise<string> {
  const photo = await shrinkPhoto(file);
  const id = await uploadFile(photo, "photo");
  taken.set(id, URL.createObjectURL(photo));
  for (const old of [...taken.keys()].slice(0, -KEPT)) {
    URL.revokeObjectURL(taken.get(old)!);
    taken.delete(old);
  }
  return id;
}

const small = (fileId: string) => `/api/files/${fileId}?size=small`;

export const photoUrl = (fileId: string): string => taken.get(fileId) ?? small(fileId);
/** Whether what the card shows is already the whole photo. */
export const isWhole = (url: string): boolean => url.startsWith("blob:");

/** For a picture's onError: after many more photos, the one from this device may be gone before its card was scrolled to. */
export const orFromServer = (fileId: string) => (e: SyntheticEvent<HTMLImageElement>) => {
  if (isWhole(e.currentTarget.src)) e.currentTarget.src = small(fileId);
};
