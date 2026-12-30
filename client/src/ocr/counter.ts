import { closer, closeViews, fitted, HINT, inRows, itemsIn, maybePallet, onceEach, SIDE, SURE, upFront, type Item, type View } from "./detections";
import type { LabelRect } from "./labelFinder";

/** Longest wait for the model, which a phone has to download the first time (about 10 MB). */
const PATIENCE = 45_000;

let worker: Worker | null = null;
let last = 0;
const waiting = new Map<number, (answer: Float32Array | null) => void>();

function start(): Worker {
  const w = new Worker(new URL("./counter.worker.ts", import.meta.url), { type: "module" });
  w.onmessage = ({ data }: MessageEvent<{ id: number; answer?: Float32Array; error?: string }>) => {
    if (data.error) stop(data.error);
    else waiting.get(data.id)?.(data.answer!);
  };
  w.onerror = (e) => stop(e.message);
  return w;
}

/** After a failure the next photo starts over, for example once the connection is back. */
function stop(why: string): void {
  console.error("Counting with the model failed", why);
  worker?.terminate();
  worker = null;
  for (const done of waiting.values()) done(null);
}

/** Fetches the model while the camera is being opened, so the first photo doesn't wait for it. */
export function warmUp(): void {
  try {
    worker ??= start();
  } catch {
    // An old phone. Counting tries again and then leaves it to the fixed rules.
  }
}

/** What the model sees in one view of the photo. */
async function look(image: HTMLCanvasElement, view: View, least = SURE): Promise<Item[] | null> {
  const { scale, left, top } = fitted(view.w, view.h);
  const square = document.createElement("canvas");
  square.width = square.height = SIDE;
  const context = square.getContext("2d", { willReadFrequently: true })!;
  context.fillStyle = "rgb(114, 114, 114)"; // the bars it was trained with
  context.fillRect(0, 0, SIDE, SIDE);
  context.imageSmoothingQuality = "high";
  context.drawImage(image, view.x, view.y, view.w, view.h, left, top, view.w * scale, view.h * scale);
  const px = context.getImageData(0, 0, SIDE, SIDE).data;
  square.width = square.height = 0; // a phone has little memory for pictures
  const all = SIDE * SIDE;
  const pixels = new Float32Array(3 * all);
  for (let i = 0; i < all; i++) for (let c = 0; c < 3; c++) pixels[c * all + i] = px[4 * i + c]! / 255;

  const id = ++last;
  const answer = await new Promise<Float32Array | null>((resolve) => {
    const late = setTimeout(() => done(null), PATIENCE);
    const done = (a: Float32Array | null) => {
      clearTimeout(late);
      waiting.delete(id);
      resolve(a);
    };
    waiting.set(id, done);
    worker ??= start();
    worker.postMessage({ id, pixels }, [pixels.buffer]);
  });
  return answer && itemsIn(answer, view, image.width, image.height, least);
}

/**
 * The items the trained model sees on a photo, each with its outline. Null when it couldn't look
 * (an old phone, no connection): then the fixed rules count alone.
 */
export async function countItems(image: HTMLCanvasElement): Promise<LabelRect[] | null> {
  try {
    const { width, height } = image;
    const hints = await look(image, { x: 0, y: 0, w: width, h: height }, HINT);
    if (!hints) return null;
    let items = hints.filter((r) => r.sure >= SURE);
    if (maybePallet(hints, width, height)) {
      const close: Item[] = [];
      for (const view of closeViews(width, height)) {
        const seen = await look(image, view);
        if (!seen) return null;
        close.push(...seen);
      }
      items = closer(items, onceEach(close), width, height);
    }
    return inRows(upFront(items, width, height)).map(({ x, y, w, h }) => ({ x, y, w, h }));
  } catch (error) {
    console.error("Counting with the model failed", error);
    return null;
  }
}
