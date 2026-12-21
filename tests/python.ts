import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** The Python server, started for a test file, with the options the test needs. */
export interface PythonServer {
  url: string;
  stop(): Promise<void>;
}

const ROOT = path.resolve(__dirname, "..");

/** The .venv folder's Python if there is one, as scripts/python.mjs picks it. */
export function python(): string {
  if (process.env.PYTHON) return process.env.PYTHON;
  const venv = process.platform === "win32" ? path.join(ROOT, ".venv", "Scripts", "python.exe") : path.join(ROOT, ".venv", "bin", "python");
  if (existsSync(venv)) return venv;
  return process.platform === "win32" ? "python" : "python3";
}

export function startPython(options: { mongo: string; db: string; storage?: string; fileStore?: "disk" | "mongodb"; signupCode?: string; trustProxy?: number }): Promise<PythonServer> {
  const args = ["-m", "backend.testing", "--mongo", options.mongo, "--db", options.db];
  if (options.storage) args.push("--storage", options.storage);
  if (options.fileStore) args.push("--file-store", options.fileStore);
  if (options.signupCode) args.push("--signup-code", options.signupCode);
  if (options.trustProxy) args.push("--trust-proxy", String(options.trustProxy));
  const child: ChildProcess = spawn(python(), args, { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`The Python server didn't start: ${out}`)), 30_000);
    child.once("exit", (code) => reject(new Error(`The Python server stopped (${code}): ${out}`)));
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const ready = /READY (\S+)/.exec(out);
      if (!ready) return;
      clearTimeout(timer);
      resolve({
        url: ready[1]!,
        stop: () =>
          new Promise((done) => {
            child.once("exit", () => done());
            child.kill("SIGTERM");
          }),
      });
    });
  });
}
