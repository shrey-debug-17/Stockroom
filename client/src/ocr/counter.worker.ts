/// <reference lib="webworker" />
import * as ort from "onnxruntime-web/wasm";
import runtime from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { SIDE } from "./detections";
import model from "./items-model.bin?url";

/** Runs the trained model away from the screen, so taps are still answered while it counts. */
ort.env.wasm.wasmPaths = { wasm: runtime };
ort.env.wasm.numThreads = 1; // more need headers that the rest of the app does without
ort.env.logLevel = "error";

const session = fetch(model)
  .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`The model couldn't be loaded (${r.status}).`))))
  .then((bytes) => ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] }));
session.catch(() => {}); // told when there is something to count

self.onmessage = async ({ data }: MessageEvent<{ id: number; pixels: Float32Array }>) => {
  try {
    const run = await session;
    const answer = await run.run({ [run.inputNames[0]!]: new ort.Tensor("float32", data.pixels, [1, 3, SIDE, SIDE]) });
    self.postMessage({ id: data.id, answer: answer[run.outputNames[0]!]!.data });
  } catch (error) {
    self.postMessage({ id: data.id, error: String(error) });
  }
};
