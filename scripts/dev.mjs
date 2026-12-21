// Development: the Python server on API_PORT (3001) reloads when backend/ changes, and Vite
// serves the screens on PORT (3000), sending /api to Python. Open http://localhost:3000.
import { spawn } from "node:child_process";
import { root, runPython } from "./python.mjs";

const apiPort = process.env.API_PORT ?? "3001";
const api = runPython(["-m", "uvicorn", "backend.main:app", "--reload", "--reload-dir", "backend", "--host", "127.0.0.1", "--port", apiPort, "--log-level", "warning"], {
  env: { ...process.env, API_PORT: apiPort },
});
const web = spawn(process.execPath, ["node_modules/vite/bin/vite.js"], { cwd: root, stdio: "inherit", env: { ...process.env, API_PORT: apiPort } });

const stop = () => {
  api.kill();
  web.kill();
};
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, stop);
for (const child of [api, web]) child.on("exit", (code) => {
  stop();
  process.exit(code ?? 0);
});
