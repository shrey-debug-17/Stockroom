import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "client",
  plugins: [react()],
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
