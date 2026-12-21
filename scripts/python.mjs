// Runs the project's Python: the .venv folder's if there is one, otherwise python (Windows) or
// python3. `node scripts/python.mjs -m backend.main` passes everything after it to Python.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

export function python() {
  if (process.env.PYTHON) return process.env.PYTHON;
  const venv = process.platform === "win32" ? path.join(root, ".venv", "Scripts", "python.exe") : path.join(root, ".venv", "bin", "python");
  if (existsSync(venv)) return venv;
  return process.platform === "win32" ? "python" : "python3";
}

export function runPython(args, options = {}) {
  const child = spawn(python(), args, { cwd: root, stdio: "inherit", ...options });
  child.on("error", () => {
    console.error("Python wasn't found. Install Python 3.13, then run: python -m venv .venv and pip install -r requirements-dev.txt");
    process.exit(1);
  });
  return child;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPython(process.argv.slice(2)).on("exit", (code) => process.exit(code ?? 1));
}
