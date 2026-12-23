/**
 * Background job manager. A long build or a dev server must not block the
 * agent loop, but its output still has to reach the model on demand.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { backgroundPool, type BackgroundPool } from "./backgroundPool.ts";
import { BuildHistory } from "./jobDependencies.ts";
import { runCommand, shellForPlatform, type CommandResult } from "../sandbox/commands.ts";
import { watchSandboxExit } from "../sandbox/win.ts";
import { buildSpawnPlan } from "../sandbox/policy.ts";
import { redactSecrets } from "../util/redact.ts";
import { boundPipeDrain, capturePipe } from "../util/capturePipe.ts";
import { resultHint, type ResultAccess } from "../tools/resultAccess.ts";
import type { ResultRef } from "../session/toolResults.ts";
import type { SandboxPolicy } from "../sandbox/paths.ts";

export type JobStatus = "queued" | "running" | "done" | "failed" | "killed";

interface JobOptions {
  cwd: string;
  policy: SandboxPolicy;
  env?: Record<string, string>;
  signal?: AbortSignal;
  checkApproval?: () => boolean;
  output?: ReturnType<ResultAccess["capture"]>;
}

function directoryIdentity(dir: string): string {
  const resolved = realpathSync.native(dir);
  const stat = statSync(resolved, { bigint: true });
  return JSON.stringify([resolved, String(stat.dev), String(stat.ino)]);
}

export interface Job {
  id: string;
  command: string;
  cwd?: string;
  startedAt: number;
  finishedAt?: number;
  status: JobStatus;
  exitCode?: number;
  output: string;
  truncated: boolean;
  resultRef?: ResultRef;
  lookupFailed?: boolean;
  child?: ChildProcess;
  waitReason?: string;
  resourceBlocked?: boolean;
  cancelQueue?: () => void;
  /** Resolves after the launcher closes and any forced-exit ACL cleanup finishes. */
  cleanup: Promise<void>;
}

const MAX_OUTPUT = 200_000;
/** 保留的后台任务上限：每个 job 带着最多 200KB 输出和一个 child 引用，不能只增不减。 */
const MAX_JOBS = 32;

export class JobManager {
  readonly builds = new BuildHistory();
  private jobs = new Map<string, Job>();
  // A cancelled job can leave the bounded history before its ACL sweep finishes.
  private pending = new Set<Promise<void>>();
  private seq = 0;
  private pool: BackgroundPool;
  onChange?: () => void;
  onForegroundChange?: () => void;
  onFinish?: (job: Job) => void;
  private readonly waiters = new Map<Job, Set<() => void>>();
  private readonly updates = new Map<string, string>();
  private ignoreThrough = 0;
  private readonly foregroundCancels = new Set<() => void>();
  private readonly foreground = new Map<string, {
    command: string; startedAt: number; transfer(): { jobId?: string; error?: string };
  }>();

  constructor(pool = backgroundPool) {
    this.pool = pool;
  }

  private notify(listener?: () => void) {
    try { listener?.(); } catch { /* Observers do not own the process. */ }
  }

  private settle(job: Job, status: "done" | "failed" | "killed", code?: number) {
    if (job.finishedAt !== undefined) return;
    job.status = status;
    job.exitCode = code;
    job.finishedAt = Date.now();
    if (status === "done" && code === 0 && job.cwd) this.builds.succeeded(job.cwd, job.id);
    for (const wake of this.waiters.get(job) ?? []) wake();
    this.evictFinished();
    if (Number(job.id.slice(4)) > this.ignoreThrough) {
      this.updates.set(job.id, job.id + " " + status + (code !== undefined ? " exit_code=" + code : ""));
      if (this.updates.size > MAX_JOBS) this.updates.delete(this.updates.keys().next().value!);
      try { this.onFinish?.(job); } catch { /* A disconnected observer cannot change the outcome. */ }
    }
    this.notify(this.onChange);
  }

  acknowledge(id: string) { this.updates.delete(id); }

  resetUpdates() {
    this.builds.clear();
    this.ignoreThrough = this.seq;
    this.updates.clear();
  }

  /** Only host-generated status, never the command or output. No extra model turn. */
  takeUpdates(allowed: (id: string) => boolean = () => true): string {
    const rows: string[] = [];
    for (const [id, row] of this.updates) {
      if (!allowed(id)) continue;
      rows.push(row);
      this.updates.delete(id);
    }
    if (!rows.length) return "";
    return "Background jobs finished: " + rows.slice(-8).join(", ") +
      (rows.length > 8 ? " (older updates omitted; see JobList)." : ".") +
      " Use JobOutput if you need the details. Do not resubmit finished jobs.";
  }

  foregroundList() {
    return [...this.foreground].map(([id, entry]) => ({
      id, command: redactSecrets(entry.command), startedAt: entry.startedAt,
    }));
  }

  transfer(id: string) {
    return this.foreground.get(id)?.transfer() ?? { error: "命令已结束或已转入后台。" };
  }

  runningCommand(command: string, cwd: string) {
    return this.list().find(j => j.command === command && j.cwd === cwd &&
      (j.status === "running" || j.status === "queued"));
  }

  /** Keep the original child, timeout, output sink and sandbox cleanup. Only
   * the owner of cancellation and the promise awaited by Bash change. */
  runForeground(command: string, options: JobOptions & { timeoutMs: number }): Promise<
    { result: CommandResult; ref?: ResultRef } | { jobId: string }
  > {
    const opts = { ...options };
    opts.signal?.throwIfAborted();
    const id = randomUUID();
    const startedAt = Date.now();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    this.foregroundCancels.add(cancel);
    opts.signal?.addEventListener("abort", cancel, { once: true });
    let job: Job | undefined;
    let tail = "";
    let seen = 0;
    let transferred!: (value: { jobId: string }) => void;
    const handoff = new Promise<{ jobId: string }>(resolve => { transferred = resolve; });
    const detach = () => {
      opts.signal?.removeEventListener("abort", cancel);
      delete opts.signal;
      delete opts.checkApproval;
      this.foregroundCancels.delete(cancel);
      if (this.foreground.delete(id)) this.notify(this.onForegroundChange);
    };
    const processResult = runCommand(command, {
      cwd: opts.cwd, policy: opts.policy, env: opts.env, signal: controller.signal,
      timeoutMs: opts.timeoutMs, output: opts.output,
      onOutput: chunk => {
        const text = chunk.toString("utf8");
        seen += text.length;
        tail = (tail + text).slice(-8_000);
        if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
        if (job) {
          job.output = tail;
          job.truncated = seen > tail.length;
        }
      },
      onSpawn: child => {
        if (controller.signal.aborted) return;
        this.foreground.set(id, { command, startedAt, transfer: () => {
          if (child.killed || child.exitCode !== null || child.signalCode !== null || controller.signal.aborted ||
              opts.checkApproval?.() === false) return { error: "命令已结束、已取消或权限已变更。" };
          const reason = this.pool.adopt(this, cleanup);
          if (reason) return { error: reason + "，命令继续在前台运行。" };
          job = { id: "job_" + ++this.seq, command, cwd: opts.cwd, startedAt, child, cleanup,
            status: "running", output: tail, truncated: seen > tail.length };
          this.jobs.set(job.id, job);
          this.builds.background(opts.cwd, command, job.id);
          this.evictFinished();
          detach();
          this.notify(this.onChange);
          transferred({ jobId: job.id });
          return { jobId: job.id };
        } });
        this.notify(this.onForegroundChange);
      },
    });
    const completed = processResult.then(async result => {
      detach();
      const ref = await opts.output?.finish(job ? 8_000 : undefined).catch(() => undefined);
      if (job) {
        job.truncated = seen > tail.length;
        job.resultRef = ref;
        job.lookupFailed = !ref && job.truncated;
        if (result.timedOut) job.output += "\n[command timed out]";
        this.settle(job, result.exitCode === 0 && !result.timedOut ? "done" : "failed", result.exitCode);
      }
      return { result, ref };
    }, async err => {
      detach();
      await opts.output?.finish().catch(() => undefined);
      if (job) {
        job.output += "\n" + redactSecrets(String(err));
        this.settle(job, "failed");
      }
      throw err;
    });
    const cleanup = completed.then(() => {}, () => {});
    this.pending.add(cleanup);
    void cleanup.then(() => this.pending.delete(cleanup));
    return Promise.race([completed, handoff]);
  }

  start(command: string, opts: JobOptions): Job {
    opts.signal?.throwIfAborted();
    const snapshot = { ...opts, policy: { ...opts.policy }, env: opts.env && { ...opts.env } };
    const identity = () => directoryIdentity(snapshot.cwd) + directoryIdentity(snapshot.policy.workspaceRoot);
    const original = identity();
    const id = "job_" + ++this.seq;
    // Keep the same promise for callers that begin waiting while still queued.
    let finish!: () => void;
    const cleanup = new Promise<void>(resolve => { finish = resolve; });
    const job: Job = {
      id, command, cwd: opts.cwd, startedAt: Date.now(), status: "queued", output: "", truncated: false, cleanup,
    };
    this.jobs.set(id, job);
    this.builds.background(opts.cwd, command, id);
    const abort = () => { if (job.status === "queued") this.kill(id); };
    const detach = () => {
      snapshot.signal?.removeEventListener("abort", abort);
      delete job.cancelQueue;
    };
    const cancel = this.pool.submit({
      owner: this,
      waiting: reason => {
        if (job.waitReason === reason) return;
        job.waitReason = reason;
        this.notify(this.onChange);
      },
      fail: (message, resourceBlocked) => {
        detach();
        finish();
        job.resourceBlocked = resourceBlocked;
        job.output = [job.waitReason, redactSecrets(message)].filter(Boolean).join("。");
        delete job.waitReason;
        this.settle(job, "failed");
      },
      launch: () => {
        detach();
        snapshot.signal?.throwIfAborted();
        if (job.waitReason && (identity() !== original || snapshot.checkApproval?.() === false)) {
          throw new Error("排队期间权限或工作目录已变化，命令未执行，请重新发起请求。");
        }
        // A long-lived dev server must not retain the approval closure and turn history.
        delete snapshot.checkApproval;
        delete snapshot.signal;
        delete job.waitReason;
        return this.spawnJob(job, snapshot).finally(finish);
      },
    });
    if (job.status === "queued") {
      job.cancelQueue = () => { cancel(); detach(); finish(); };
      opts.signal?.addEventListener("abort", abort, { once: true });
    }
    this.evictFinished();
    return job;
  }

  private spawnJob(job: Job, opts: JobOptions): Promise<void> {
    const shell = shellForPlatform();
    const plan = buildSpawnPlan(job.command, { cwd: opts.cwd, policy: opts.policy, shell, env: opts.env });
    const child = spawn(plan.command, plan.args, {
      cwd: opts.cwd,
      detached: !!plan.leaseRoot, // supervisor handles parent death and ACL cleanup
      env: plan.env as Record<string, string>,
      windowsHide: true,
    });
    const cleanup = watchSandboxExit(child, plan);
    this.pending.add(job.cleanup);
    void job.cleanup.then(() => this.pending.delete(job.cleanup));
    job.status = "running";
    job.child = child;

    const omission = "\n[earlier output omitted]\n";
    const headLimit = Math.floor((MAX_OUTPUT - omission.length) / 2);
    const tailLimit = MAX_OUTPUT - omission.length - headLimit;
    const safeTail = (chunk: Buffer): string => {
      let start = Math.max(0, chunk.length - tailLimit);
      while (start < chunk.length && (chunk[start]! & 0xc0) === 0x80) start++;
      return chunk.subarray(start).toString("utf8");
    };
    const safeHead = (chunk: Buffer): string => {
      let end = Math.min(headLimit, chunk.length);
      while (end > 0 && end < chunk.length && (chunk[end]! & 0xc0) === 0x80) end--;
      return chunk.subarray(0, end).toString("utf8");
    };
    const append = (chunk: Buffer) => {
      if (!job.truncated && job.output.length + chunk.length <= MAX_OUTPUT) {
        job.output += chunk.toString("utf8");
        return;
      }
      job.truncated = true;
      // 若单个 data 块本身巨大，只对首尾小窗口做解码；不先把整块转成字符串。
      if (chunk.length > MAX_OUTPUT) {
        const head = job.output ? job.output.slice(0, headLimit) : safeHead(chunk);
        const tail = safeTail(chunk);
        job.output = head + omission + tail;
        return;
      }
      const marker = job.output.indexOf(omission);
      const head = marker >= 0 ? job.output.slice(0, marker) : job.output.slice(0, headLimit);
      const oldTail = marker >= 0 ? job.output.slice(marker + omission.length) : job.output.slice(headLimit);
      const tail = (oldTail + chunk.toString("utf8")).slice(-tailLimit);
      job.output = head + omission + tail;
    };
    if (opts.output) boundPipeDrain(child, opts.output);
    const drained = Promise.all([
      capturePipe(child.stdout, false, append, opts.output),
      capturePipe(child.stderr, true, append, opts.output),
    ]);
    child.on("error", (err) => {
      append(Buffer.from("\n[spawn error] " + err.message));
      this.settle(job, "failed");
    });
    const stored = drained.then(async () => {
      if (opts.output) {
        job.resultRef = await opts.output.finish();
        job.lookupFailed = !job.resultRef && (job.truncated || job.output.length > 8_000);
      }
    });
    child.on("close", async (code) => {
      await stored;
      this.settle(job, code === 0 ? "done" : "failed", code ?? 1);
    });
    this.notify(this.onChange);
    return opts.output ? Promise.all([cleanup, stored]).then(() => {}) : cleanup;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /** 回收已结束的最旧任务；运行中的不动（它们还可能在写输出）。 */
  private evictFinished(): void {
    if (this.jobs.size <= MAX_JOBS) return;
    const finished = [...this.jobs.values()]
      .filter((j) => j.status !== "running" && j.status !== "queued")
      .sort((a, b) => a.startedAt - b.startedAt);
    for (const job of finished) {
      if (this.jobs.size <= MAX_JOBS) break;
      this.jobs.delete(job.id);
    }
  }

  list(): Job[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  kill(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    if (job.status === "queued") {
      job.cancelQueue?.();
      delete job.waitReason;
    } else if (job.status !== "running" || !job.child?.kill("SIGKILL")) return false;
    this.settle(job, "killed");
    return true;
  }

  async killAndWait(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job || !this.kill(id)) return false;
    await job.cleanup;
    return true;
  }

  get busy(): boolean {
    return this.pending.size > 0 || this.list().some(job => job.status === "running" || job.status === "queued");
  }

  async killAll(): Promise<void> {
    for (const cancel of this.foregroundCancels) cancel();
    for (const job of this.jobs.values()) {
      if (job.status === "running" || job.status === "queued") this.kill(job.id);
    }
    await Promise.all(this.pending);
  }

  async waitFor(id: string, timeoutMs: number, signal?: AbortSignal): Promise<Job | undefined> {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (job.finishedAt !== undefined || !(timeoutMs > 0)) return job;
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const listeners = this.waiters.get(job) ?? new Set<() => void>();
      this.waiters.set(job, listeners);
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        listeners.delete(done);
        if (!listeners.size) this.waiters.delete(job);
        if (signal?.aborted) reject(signal.reason);
        else resolve();
      };
      const abort = () => done();
      const timer = setTimeout(done, Math.min(timeoutMs, 2_147_483_647));
      listeners.add(done);
      signal?.addEventListener("abort", abort, { once: true });
    });
    return job;
  }
}

export function formatJob(job: Job, full = false): string {
  const elapsed = ((job.finishedAt ?? Date.now()) - job.startedAt) / 1000;
  const head = [
    "job_id=" + job.id,
    "status=" + job.status,
    job.waitReason ?? "",
    job.exitCode !== undefined ? "exit_code=" + job.exitCode : "",
    "elapsed=" + elapsed.toFixed(1) + "s",
  ]
    .filter(Boolean)
    .join(" ");
  const safe = redactSecrets(job.output);
  const body = full ? safe : safe.slice(-8000);
  const note = job.truncated ? "\n[output truncated]" : "";
  const lookup = job.resultRef ? resultHint(job.resultRef) : job.lookupFailed ? "\n[Long output could not be saved for lookup.]" : "";
  return head + "\n" + (body.trim() || "(no output yet)") + note + lookup;
}
