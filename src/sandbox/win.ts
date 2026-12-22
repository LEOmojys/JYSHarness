/** Build the Windows restricted-token launcher using the in-box compiler. */
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configHome } from "../core/configStore.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.join(HERE, "..", "..", "scripts", "sandbox", "jys-sandbox.cs");
const CSC_CANDIDATES = [
  "C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe",
  "C:/Windows/Microsoft.NET/Framework/v4.0.30319/csc.exe",
];

export interface WinSandbox {
  ok: boolean;
  helper: string | null;
  note: string;
}

let cached: WinSandbox | null = null;

function csc(): string | null {
  for (const candidate of CSC_CANDIDATES) if (existsSync(candidate)) return candidate;
  return null;
}

/** Compile the launcher once; reuse only for identical source. */
export function ensureWinSandbox(logger?: { warn(m: string): void }): WinSandbox {
  if (cached) return cached;
  if (process.platform !== "win32") {
    cached = { ok: false, helper: null, note: "not windows" };
    return cached;
  }
  if (!existsSync(SOURCE)) {
    cached = { ok: false, helper: null, note: "launcher source missing: " + SOURCE };
    return cached;
  }
  const note = "write-restricted token + per-command workspace ACL + Job Object";
  try {
    const digest = createHash("sha256").update(readFileSync(SOURCE)).digest("hex").slice(0, 20);
    const helper = path.join(configHome(), "bin", "jys-sandbox-" + digest + ".exe");
    if (!existsSync(helper)) {
      const compiler = csc();
      if (!compiler) throw new Error("csc.exe not found (needs .NET Framework 4)");
      mkdirSync(path.dirname(helper), { recursive: true });
      const tmp = helper + "." + randomUUID() + ".exe";
      try {
        execFileSync(compiler, ["/nologo", "/optimize+", "/target:exe", "/out:" + tmp, SOURCE], {
          stdio: "pipe", windowsHide: true,
        });
        try { renameSync(tmp, helper); }
        catch (err) { if (!existsSync(helper)) throw err; }
      } finally { rmSync(tmp, { force: true }); }
    }
    cached = { ok: true, helper, note };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger?.warn("sandbox launcher build failed: " + message);
    cached = { ok: false, helper: null, note: "build failed: " + message.slice(0, 200) };
  }
  return cached;
}

// Coalesce a burst of cancellations per directory without blocking the event
// loop. If another launcher dies during a sweep it needs a subsequent pass.
const sweeps = new Map<string, Promise<void>>();
function sweep(command: string, root: string): Promise<void> {
  const previous = sweeps.get(root);
  if (previous) return previous;
  const pending = new Promise<void>(resolve => {
    setImmediate(() => {
      sweeps.delete(root);
      execFile(command, ["--sweep", root], { windowsHide: true, timeout: 35_000 }, err => {
        if (err) console.warn("[sandbox] 清理临时权限失败，下次启动时会重试：" + root);
        resolve();
      });
    });
  });
  sweeps.set(root, pending);
  return pending;
}

/** TerminateProcess skips the launcher's finally. Wait for close so the OS has
 * released the liveness marker before sweeping abandoned grants. */
export function watchSandboxExit(child: ChildProcess, plan: { command: string; leaseRoot?: string }): Promise<void> {
  const root = plan.leaseRoot;
  // Even without Windows ACLs, wait for the process we own to exit. Descendants
  // may keep stdio open after that, so don't wait for pipe closure here.
  if (!root) return new Promise(resolve => {
    child.once("exit", () => resolve());
    child.once("error", () => { if (!child.pid) resolve(); });
  });
  return new Promise(resolve => {
    child.once("close", (code, signal) => {
      if (signal || child.killed || code === 125 || code === null || code < 0) resolve(sweep(plan.command, root));
      else resolve();
    });
  });
}
