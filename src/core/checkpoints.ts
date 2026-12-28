/**
 * Checkpoints (ch.14 "reversibility first"): every mutating file tool records the
 * previous content first, so the user can undo an agent action and the UI can
 * show a real diff instead of "trust me, it changed".
 */
import { lstatSync, openSync, closeSync, readFileSync, writeFileSync, renameSync, unlinkSync, chmodSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { guardPath, type SandboxPolicy } from "../sandbox/paths.ts";
import { redactSecrets } from "../util/redact.ts";

export interface Checkpoint {
  path: string;
  before: Buffer | null;
  mode?: number;
  after?: string | null;
  afterSize?: number;
  at: number;
}

export type DiffKind = "ctx" | "add" | "del";
export interface DiffLine {
  kind: DiffKind;
  text: string;
  oldNo?: number;
  newNo?: number;
}

const MAX_DIFF_LINES = 400;
/** 保留的检查点帧上限：撤销只需要最近若干步，没必要把整段会话留在内存。 */
const MAX_CHECKPOINTS = 500;

/** Trim common prefix/suffix, then mark the middle as a replacement. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const out: DiffLine[] = [];
  const ctxFrom = Math.max(0, start - 3);
  for (let i = ctxFrom; i < start; i++) out.push({ kind: "ctx", text: a[i], oldNo: i + 1, newNo: i + 1 });
  for (let i = start; i <= endA; i++) out.push({ kind: "del", text: a[i], oldNo: i + 1 });
  for (let i = start; i <= endB; i++) out.push({ kind: "add", text: b[i], newNo: i + 1 });
  const ctxTo = Math.min(a.length, endA + 4);
  for (let i = endA + 1; i < ctxTo; i++) out.push({ kind: "ctx", text: a[i], oldNo: i + 1, newNo: i + 1 });
  return out.length > MAX_DIFF_LINES ? out.slice(0, MAX_DIFF_LINES) : out;
}

export interface FileChange {
  path: string;
  diff: DiffLine[];
  created: boolean;
}

/**
 * 一次工具调用对应的检查点帧。
 *
 * 为什么不能放在实例字段里：两个子 Agent 并发写文件时，beginCall() 会把
 * 对方的帧直接清掉 —— 结果一个文件的改动**没有任何检查点**，undo 恢复不了。
 * 实测（修复前）：两个并发 Write 只产生 1 个检查点，第一个调用的 changes 是 null。
 *
 * 所以帧跟着**异步上下文**走（AsyncLocalStorage），而不是跟着 store 实例走。
 */
export type CheckpointFrame = Checkpoint[];

const frames = new AsyncLocalStorage<CheckpointFrame>();

function fingerprint(data: Buffer | string | null) {
  return data === null ? null : createHash("sha256").update(data).digest("hex");
}

function snapshot(file: string, expectedSize?: number) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { bytes: null, mode: undefined };
  if (!stat.isFile()) throw new Error("Expected a regular file");
  if (expectedSize !== undefined && stat.size !== expectedSize) throw new Error("File size changed since edit");
  return { bytes: readFileSync(file), mode: stat.mode & 0o777 };
}

function restore(f: Checkpoint) {
  const check = () => {
    if (fingerprint(snapshot(f.path, f.afterSize).bytes) !== f.after) throw new Error("File changed since edit");
  };
  if (f.before === null) {
    check();
    unlinkSync(f.path);
    return;
  }
  const tmp = path.join(path.dirname(f.path), ".jys-undo-" + randomUUID());
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try { writeFileSync(fd, f.before); } finally { closeSync(fd); }
    if (f.mode !== undefined && process.platform !== "win32") chmodSync(tmp, f.mode);
    check();
    renameSync(tmp, f.path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

export class CheckpointStore {
  private stack: { files: Checkpoint[]; id: string }[] = [];
  private seq = 0;

  /** 开一帧（只是一个新数组，不碰任何共享状态）。 */
  beginCall(): CheckpointFrame {
    return [];
  }

  /** 在该帧的异步上下文里执行工具：并发调用各自独立，嵌套调用也能正确分层。 */
  track<T>(frame: CheckpointFrame, fn: () => Promise<T>): Promise<T> {
    return frames.run(frame, fn);
  }

  /** Called by a tool *before* it writes. Idempotent per path per call. */
  record(absPath: string, intended?: string): string | null | undefined {
    // 用异步上下文里的帧；没有上下文（工具被直接调用）就不记录 ——
    // 以前这里还有一个实例级 `current` 兜底，但它从来没有被赋过非 null 值。
    const frame = frames.getStore();
    if (!frame) return;
    if (frame.some((c) => c.path === absPath)) return;
    const { bytes, mode } = snapshot(absPath);
    frame.push({ path: absPath, before: bytes, mode, at: Date.now(),
      after: intended === undefined ? undefined : fingerprint(intended) });
    return bytes?.toString("utf8") ?? null;
  }

  /** Close the given call frame and return the realized file changes. */
  commitCall(frame?: CheckpointFrame): FileChange[] {
    const files = frame ?? frames.getStore() ?? [];
    if (!files.length) return [];
    const changed: Checkpoint[] = [];
    const changes: FileChange[] = [];
    for (const f of files) {
      let after: Buffer | null;
      try {
        after = snapshot(f.path).bytes;
      } catch {
        continue;
      }
      if (after === null ? f.before === null : f.before?.equals(after)) continue;
      const actual = fingerprint(after);
      // Never adopt an unrelated edit that landed between rename and commitCall.
      if (f.after !== undefined && f.after !== actual) continue;
      f.after = actual;
      f.afterSize = after?.length;
      changed.push(f);
      changes.push({
        path: f.path,
        created: f.before === null,
        diff: diffLines(redactSecrets(f.before?.toString() ?? ""), redactSecrets(after?.toString() ?? "")),
      });
    }
    // Failed atomic replacements and no-op writes must not consume an undo step.
    if (changed.length) {
      this.stack.push({ files: changed, id: "ck_" + ++this.seq });
      if (this.stack.length > MAX_CHECKPOINTS) this.stack.splice(0, this.stack.length - MAX_CHECKPOINTS);
    }
    return changes;
  }

  /**
   * Restore the most recent call that changed files.
   *
   * 传 policy 时回滚写入也要过沙箱守卫：`/undo` 是服务端直接暴露的写入路径，
   * 不检查的话 read-only 模式照样能把文件写回去。
   */
  undoLast(policy?: SandboxPolicy): { restored: string[]; id: string; skipped?: string[] } | null {
    const entry = this.stack.pop();
    if (!entry) return null;
    const restored: string[] = [];
    const skipped: string[] = [];
    const remaining: Checkpoint[] = [];
    for (const f of [...entry.files].reverse()) {
      if (policy && guardPath(f.path, { access: "write", policy }).decision !== null) {
        skipped.push(f.path);
        remaining.push(f);
        continue;
      }
      try {
        restore(f);
        restored.push(f.path);
      } catch {
        // 保留失败项供用户修复权限/占用后再次 undo；其他文件仍可先恢复。
        skipped.push(f.path);
        remaining.push(f);
      }
    }
    // 整帧都恢复失败或被策略拒绝：放回原帧，下一次仍可重试。
    if (!restored.length) {
      this.stack.push(entry);
      return skipped.length ? { restored, id: entry.id, skipped } : null;
    }
    // 部分恢复成功时只保留失败文件，已恢复的路径不能再次写旧快照覆盖后续编辑。
    if (remaining.length) this.stack.push({ ...entry, files: remaining.reverse() });
    return skipped.length ? { restored, id: entry.id, skipped } : { restored, id: entry.id };
  }

  depth(): number {
    return this.stack.length;
  }
}
