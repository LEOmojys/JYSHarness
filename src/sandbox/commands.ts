/**
 * Command-level hardening for shell tools (ch.7.2). The permission engine owns
 * policy; this module owns mechanical execution concerns: the platform shell,
 * timeouts, cancellation, and output clipping.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { truncateOutput } from "../util/truncate.ts";
import { redactSecrets } from "../util/redact.ts";
import type { SandboxPolicy } from "./paths.ts";
import { watchSandboxExit } from "./win.ts";
import { buildSpawnPlan } from "./policy.ts";
import { memoryPressure } from "./resources.ts";
import { boundPipeDrain, capturePipe, type OutputSink } from "../util/capturePipe.ts";

/** Find an executable on PATH (and a couple of well-known install locations). */
function whichSync(cmd: string, extra: string[] = []): string | null {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  for (const candidate of extra) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

let cachedShell: { cmd: string; args: string[] } | null = null;

export interface CommandResult {
  resourceBlocked?: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  truncated: boolean;
}

const MAX_STREAM = 200_000;
/** 超限后继续保留的尾部窗口：报错几乎总在最后几行。 */
const TAIL_STREAM = 64_000;

export function shellForPlatform(): { cmd: string; args: string[] } {
  if (cachedShell) return cachedShell;
  if (process.platform === "win32") {
    const flags = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];
    const pwsh =
      (process.env.HARNESS_SHELL && existsSync(process.env.HARNESS_SHELL) ? process.env.HARNESS_SHELL : null) ??
      whichSync("pwsh", [
        path.join(process.env.ProgramFiles ?? "C:/Program Files", "PowerShell", "7", "pwsh.exe"),
      ]);
    if (pwsh) {
      cachedShell = { cmd: pwsh, args: flags };
      return cachedShell;
    }
    const legacy =
      whichSync("powershell", [
        path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ]) ?? "powershell.exe";
    cachedShell = { cmd: legacy, args: flags };
    return cachedShell;
  }
  const bash = whichSync("bash") ?? "/bin/bash";
  cachedShell = { cmd: bash, args: ["-lc"] };
  return cachedShell;
}

export async function runCommand(
  command: string,
  opts: {
    cwd: string;
    timeoutMs?: number;
    env?: Record<string, string>;
    signal?: AbortSignal;
    policy: SandboxPolicy;
    output?: OutputSink;
    onSpawn?: (child: ChildProcess) => void;
    onOutput?: (chunk: Buffer) => void;
  },
): Promise<CommandResult> {
  opts.signal?.throwIfAborted();
  const pressure = memoryPressure();
  if (pressure) return {
    resourceBlocked: true, exitCode: 125, timedOut: false, truncated: false,
    stdout: "", stderr: pressure + "，命令未启动。请先释放内存，或用 JobList 和 JobKill 管理后台任务。",
  };
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const shell = shellForPlatform();
  const cwd = opts.cwd || opts.policy.workspaceRoot;

  return new Promise<CommandResult>((resolve, reject) => {
    const plan = buildSpawnPlan(command, { cwd, policy: opts.policy, shell, env: opts.env });
    const child = spawn(plan.command, plan.args, {
      cwd,
      // Keep the supervisor out of libuv's kill-on-parent-exit job. It watches
      // the parent handle itself and must survive long enough to revoke ACLs.
      detached: !!plan.leaseRoot,
      env: plan.env as Record<string, string>,
      windowsHide: true,
    });
    const cleanup = watchSandboxExit(child, plan);

    let stdout = "";
    let stderr = "";
    let outBytes = 0;
    let errBytes = 0;
    let outDropped = 0;
    let errDropped = 0;
    let tailOut = "";
    let tailErr = "";
    let killed = false;

    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const onAbort = () => {
      killed = true;
      child.kill("SIGKILL");
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    if (opts.output) boundPipeDrain(child, opts.output);
    const stdoutDone = capturePipe(child.stdout, false, (d: Buffer) => {
      opts.onOutput?.(d);
      if (outBytes < MAX_STREAM) {
        stdout += d.toString("utf8");
        outBytes += d.length;
      } else {
        // 超限后不能直接丢弃：命令报错几乎总在最后几行，而 formatCommandResult
        // 承诺"头尾都留"。保留一个滚动尾窗，才有"尾"可留。
        outDropped += d.length;
        tailOut = (tailOut + d.toString("utf8")).slice(-TAIL_STREAM);
      }
    }, opts.output);
    const stderrDone = capturePipe(child.stderr, true, (d: Buffer) => {
      opts.onOutput?.(d);
      if (errBytes < MAX_STREAM) {
        stderr += d.toString("utf8");
        errBytes += d.length;
      } else {
        errDropped += d.length;
        tailErr = (tailErr + d.toString("utf8")).slice(-TAIL_STREAM);
      }
    }, opts.output);

    // Node emits close after a spawn failure. A failed kill can also emit
    // error while the process still needs its timeout and abort listener.
    let failure: Error | undefined;
    child.on("error", err => { failure = err; });

    child.on("close", async (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      await Promise.all([cleanup, stdoutDone, stderrDone]);
      if (failure) return reject(failure);
      const withTail = (head: string, dropped: number, tail: string): string =>
        dropped ? head + "\n[... " + dropped + " bytes omitted ...]\n" + tail : head;
      resolve({
        stdout: withTail(stdout, outDropped, tailOut),
        stderr: withTail(stderr, errDropped, tailErr),
        exitCode: code ?? (killed ? 124 : 1),
        timedOut: killed,
        truncated: outDropped > 0 || errDropped > 0,
      });
    });
    if (opts.onSpawn) child.once("spawn", () => opts.onSpawn!(child));
  });
}

/** Render a command result in the shape the model expects to read. */
export function formatCommandResult(r: CommandResult, maxChars = 30_000): string {
  // 头尾都留：命令报错几乎总在最后几行，只截头会把最有用的部分丢掉。
  const clip = (s: string): string => truncateOutput(redactSecrets(s), maxChars).content;
  const parts: string[] = ["exit_code=" + r.exitCode];
  if (r.timedOut) parts.push("timed_out=true");
  if (r.stdout.trim()) parts.push(clip(r.stdout));
  if (r.stderr.trim()) parts.push("[stderr]\n" + clip(r.stderr));
  return parts.join("\n");
}
