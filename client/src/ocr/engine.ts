import type { Worker } from "tesseract.js";

/** Tesseract page modes used here. */
export const MODE = { auto: "3", block: "6", sparse: "11" } as const;

export interface OcrLine {
  text: string;
  /** Vertical position as a fraction of the image height. */
  top: number;
  bottom: number;
  words: { text: string; left: number; top: number; right: number; bottom: number; confidence: number }[];
}

let worker: Promise<Worker> | null = null;
let queue: Promise<unknown> = Promise.resolve();

async function start(): Promise<Worker> {
  const { createWorker, OEM } = await import("tesseract.js");
  return createWorker("eng", OEM.LSTM_ONLY, {
    workerPath: "/ocr/worker.min.js",
    corePath: "/ocr/core",
    langPath: "/ocr/lang",
    workerBlobURL: false,
  });
}

/** One worker, one job at a time: phones run out of memory with more. */
export function recognise(
  image: HTMLCanvasElement,
  mode: (typeof MODE)[keyof typeof MODE],
  whitelist = "",
): Promise<{ text: string; lines: OcrLine[]; confidence: number }> {
  const job = queue.then(async () => {
    worker ??= start().catch((error: unknown) => {
      worker = null;
      throw error;
    });
    const w = await worker;
    await w.setParameters({
      tessedit_pageseg_mode: mode as never,
      tessedit_char_whitelist: whitelist,
      preserve_interword_spaces: "1",
      user_defined_dpi: "300",
    });
    const { data } = await w.recognize(image, {}, { text: true, blocks: true });
    const lines = (data.blocks ?? [])
      .flatMap((b) => b.paragraphs)
      .flatMap((p) => p.lines)
      .map((l) => ({
        text: l.text,
        top: l.bbox.y0 / image.height,
        bottom: l.bbox.y1 / image.height,
        words: l.words.map((w) => ({
          text: w.text,
          left: w.bbox.x0 / image.width,
          top: w.bbox.y0 / image.height,
          right: w.bbox.x1 / image.width,
          bottom: w.bbox.y1 / image.height,
          confidence: w.confidence,
        })),
      }));
    return { text: data.text, lines, confidence: data.confidence };
  });
  queue = job.catch(() => undefined);
  return job;
}
