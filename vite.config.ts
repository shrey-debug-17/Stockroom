import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/** The program that runs the counting model is 15 MB, 4 MB packed. Packed once here, not by the small server. */
const packed: Plugin = {
  name: "packed-wasm",
  apply: "build",
  async writeBundle({ dir }) {
    const assets = path.join(dir!, "assets");
    for (const name of await readdir(assets)) {
      if (name.endsWith(".wasm")) await writeFile(path.join(assets, `${name}.gz`), gzipSync(await readFile(path.join(assets, name)), { level: 9 }));
    }
  },
};

export default defineConfig({
  root: "client",
  plugins: [react(), packed],
  // In development the Python server runs beside Vite (npm run dev); /api goes to it. The Host
  // header is passed on unchanged, so Python's same-site check sees the address the phone used.
  server: {
    port: Number(process.env.PORT ?? 3000),
    strictPort: true,
    host: true,
    proxy: { "/api": { target: `http://127.0.0.1:${process.env.API_PORT ?? 3001}`, changeOrigin: false } },
  },
  build: { outDir: "../dist/client", emptyOutDir: true, target: "es2022", chunkSizeWarningLimit: 1500 },
});
