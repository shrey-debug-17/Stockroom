// Copies the OCR engine, its English model and the PDF data files out of node_modules, so the
// browser loads them from this app and never from a public CDN.
import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const from = (...parts) => path.join(root, "node_modules", ...parts);
const to = (...parts) => path.join(root, "client", "public", ...parts);

await Promise.all(["ocr", "pdfjs"].map((dir) => rm(to(dir), { recursive: true, force: true })));
await mkdir(to("ocr", "core"), { recursive: true });

await Promise.all([
  cp(from("tesseract.js", "dist", "worker.min.js"), to("ocr", "worker.min.js")),
  cp(from("@tesseract.js-data", "eng", "4.0.0_best_int", "eng.traineddata.gz"), to("ocr", "lang", "eng.traineddata.gz")),
  ...["", "-simd", "-relaxedsimd"].map((kind) => {
    const file = `tesseract-core${kind}-lstm.wasm.js`;
    return cp(from("tesseract.js-core", file), to("ocr", "core", file));
  }),
  cp(from("zxing-wasm", "dist", "reader", "zxing_reader.wasm"), to("ocr", "zxing_reader.wasm")),
  ...["cmaps", "standard_fonts", "wasm", "iccs"].map((dir) => cp(from("pdfjs-dist", dir), to("pdfjs", dir), { recursive: true })),
]);
