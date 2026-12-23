import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionStore } from "../session/store.ts";
import type { PreparedCall } from "../tools/registry.ts";
import type { ToolContext, ToolResult } from "../tools/types.ts";
import { stableKey } from "../util/async.ts";
import { fileVersion } from "../util/readCache.ts";
import { writeTarget } from "./toolSchedule.ts";

interface Marker {
  id: string;
  attempt: string;
  pid: number;
}

interface Operation {
  key: string;
  file?: string;
  target?: string | null;
  external: boolean;
}

const unavailable = "无法安全读写操作记录，已停止本次调用。请先检查会话存储和上一次操作的实际结果。";
const submitted = "相同命令已提交后台，未重复执行。请使用 JobOutput 核实状态和结果。";
const uncertain = "上次操作可能已生效。请先用只读方式核实结果，无法核实时向用户说明风险。不要重复提交或改用其他工具绕过检查。";

function blocked(content: string): ToolResult {
  return { content, isError: true, metadata: { replayBlocked: true } };
}

async function load(file: string): Promise<Marker | undefined> {
  const info = await lstat(file).catch(err => {
    if (err.code !== "ENOENT") throw err;
  });
  if (!info) return;
  if (!info.isFile() || info.size > 256) throw Error(unavailable);
  const marker = JSON.parse(await readFile(file, "utf8")) as Marker;
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  if (typeof marker.id !== "string" || typeof marker.attempt !== "string" ||
      !uuid.test(marker.id) || !uuid.test(marker.attempt) || !Number.isSafeInteger(marker.pid) || marker.pid < 0) {
    throw Error(unavailable);
  }
  return marker;
}

function alive(pid: number): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== "ESRCH"; }
}

// An approval for an old attempt cannot replace a newer operation. Use an
// exclusive staging file and never truncate the last durable record in place.
async function save(file: string, marker: Marker, previous?: string): Promise<void> {
  const options = { flag: "wx", mode: 0o600, flush: true };
  if (!previous) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(marker), options);
    return;
  }
  const tmp = file + "." + previous;
  await writeFile(tmp, JSON.stringify(marker), options);
  try {
    if ((await load(file))?.attempt !== previous) throw Error(unavailable);
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** One user task, shared by all model turns and delegated queries. Only opaque
 * IDs and fingerprints go to disk. No tool arguments, commands or responses. */
export class ToolOperations {
  private readonly store?: SessionStore;
  private readonly sessionId: string;
  private readonly entries = new Map<string, "running" | "unknown" | "completed" | "submitted">();
  private readonly completed = new Map<string, string>();
  private readonly reviewed = new Set<string>();
  private readonly prerequisites = new Map<string, string[]>();

  constructor(store?: SessionStore, sessionId = "") {
    this.store = store;
    this.sessionId = sessionId;
  }

  /** Keep an omitted declaration on a retry of the same command. A fresh
   * explicit list can point at a replacement build after a repair. */
  commandDependencies(cwd: string, command: string, ids?: string[]): string[] | undefined {
    const key = createHash("sha256").update(stableKey([cwd, command.trim()])).digest("hex");
    if (ids) this.prerequisites.set(key, [...ids]);
    return this.prerequisites.get(key)?.slice();
  }

  private operation(call: PreparedCall, cwd: string): Operation | undefined {
    const { name, input } = call.request;
    if (!call.tool || (call.tool.isReadOnly && !call.tool.isDestructive)) return;
    // Delegated tool calls are guarded individually. These other built-ins
    // manage session-local state or have their own revision checks.
    if (["Agent", "TodoWrite", "JobKill", "Memory"].includes(name)) return;
    const target = writeTarget(call, cwd);
    const args = name === "Bash" ? { command: input.command }
      : target ? { ...input, file_path: target } : input;
    const key = createHash("sha256").update(stableKey([cwd, name, args])).digest("hex");
    return { key, target, file: this.store?.operationFile(this.sessionId, key),
      external: !target && (name !== "Bash" || input.run_in_background === true) };
  }

  /** Called after PreToolUse rewrites, before ordinary approval grants. */
  async review(call: PreparedCall, cwd: string): Promise<{ deny?: string; confirm?: string }> {
    try {
      const op = this.operation(call, cwd);
      if (!op) return {};
      const state = this.entries.get(op.key);
      if (state === "submitted") return { deny: submitted };
      if (state === "completed") return { deny: "本次用户任务中相同操作已成功，未重复执行。请使用此前的结果。" };
      if (state === "running") return { deny: "相同操作正在执行，请等待结果。" };
      if (state === "unknown" || this.reviewed.has(op.key)) return { deny: uncertain };
      if (!op.file) return {};
      const prior = await load(op.file);
      if (!prior) return {};
      if (alive(prior.pid)) return { deny: "相同操作正在执行或等待结果持久化，未重复提交。" };
      if (this.reviewed.has(op.key)) return { deny: uncertain };
      this.reviewed.add(op.key);
      return { confirm: prior.attempt };
    } catch { return { deny: unavailable }; }
  }

  async run(call: PreparedCall, cwd: string, execute: (ctx: Partial<ToolContext>) => Promise<ToolResult>): Promise<ToolResult> {
    let op: Operation | undefined;
    try { op = this.operation(call, cwd); } catch { return blocked(unavailable); }
    if (!op) return execute({});
    const { key, file, target } = op;
    // Multiple calls can pass the gate before the first one starts.
    const priorState = this.entries.get(key);
    if (priorState === "submitted") return blocked(submitted);
    if (priorState) return blocked(priorState === "completed" ? "相同操作已成功，未重复执行。"
      : priorState === "running" ? "相同操作正在执行，未重复提交。" : uncertain);
    this.entries.set(key, "running");
    const marker: Marker = { id: randomUUID(), attempt: randomUUID(), pid: process.pid };
    try {
      if (file) {
        if (call.confirmedAttempt) {
          const prior = await load(file);
          if (!prior || prior.attempt !== call.confirmedAttempt || alive(prior.pid)) throw Error(unavailable);
          marker.id = prior.id;
        }
        await save(file, marker, call.confirmedAttempt);
      }
    } catch {
      this.entries.delete(key);
      return blocked(unavailable);
    }

    let version: string | undefined;
    let observedPath: string | undefined;
    let result: ToolResult;
    try {
      result = await execute({ operationId: marker.id, onFileCommit: target ? (abs, committed) => {
        if ((process.platform === "win32" ? abs.toLowerCase() : abs) === target) {
          version = committed;
          observedPath = abs;
        }
      } : undefined });
    } catch {
      result = { content: "工具执行中断。", isError: true, metadata: { outcomeUnknown: true } };
    }
    if (version && observedPath && result.isError && call.checkApproval?.() !== false) {
      const current = await stat(observedPath).catch(() => undefined);
      if (current && fileVersion(current) === version) {
        result = { content: "已核对文件版本，修改已提交，无需重试。", metadata: {
          changes: result.metadata?.changes, reconciled: true, observations: [{ path: observedPath, version }],
        } };
      }
    }
    // A remote error can follow a partial commit. A tool may explicitly attest
    // that nothing ran. Even that cannot resolve an earlier uncertain attempt.
    const ambiguousError = op.external && call.request.name !== "Bash" && result.isError &&
      !result.metadata?.permissionChanged && !result.metadata?.resourceBlocked && result.metadata?.outcomeUnknown !== false;
    const unknown = result.metadata?.outcomeUnknown === true || ambiguousError || (call.confirmedAttempt && result.isError);
    if (unknown) {
      this.entries.set(key, "unknown");
      if (file) await save(file, { ...marker, pid: 0 }, marker.attempt).catch(() => {});
      return { ...result, content: uncertain + "\n" + result.content, isError: true,
        metadata: { ...result.metadata, operationId: marker.id, outcomeUnknown: true } };
    }
    const background = call.request.name === "Bash" && !!result.metadata?.jobId;
    if ((op.external || result.metadata?.reconciled || background) && !result.isError) {
      this.entries.set(key, background ? "submitted" : "completed");
      if (file) this.completed.set(file, marker.attempt);
    } else {
      this.entries.delete(key);
      if (file) await unlink(file).catch(() => {});
    }
    return { ...result, metadata: { ...result.metadata, operationId: marker.id } };
  }

  /** External successes remain protected until the parent transcript is flushed. */
  async finish(persisted: boolean): Promise<void> {
    for (const [file, attempt] of this.completed) {
      try {
        const marker = await load(file);
        if (marker?.attempt !== attempt) continue;
        if (persisted) await unlink(file);
        else await save(file, { ...marker, pid: 0 }, attempt);
      } catch { /* keep the marker on storage failure */ }
    }
  }
}
