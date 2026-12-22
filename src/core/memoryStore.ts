/** The checkout is untrusted. Only the host's record of the last approved
 * revision can authorize a Markdown snapshot, never a flag inside that file. */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { configHome } from "./configStore.ts";
import { isInside, realResolve } from "../sandbox/paths.ts";

export interface MemoryEntry { text: string; at: string }
export interface MemoryLog {
  action: string;
  at: string;
  origin: "host" | "agent-approved" | "file-reviewed";
  count: number;
}
interface RecordFile {
  id: string;
  current: MemoryEntry[];
  previous?: MemoryEntry[];
  audit: MemoryLog[];
}
export const memoryPath = (root: string) => path.join(root, ".harness", "memory.md");
export const digest = (data: string) => createHash("sha256").update(data).digest("hex");
export const render = (entries: MemoryEntry[]) =>
  entries.map(e => "- [" + (e.at || "manual") + "] " + e.text + "\n").join("");
const markdown = (entries: MemoryEntry[]) => "# 项目记忆\n\n" + render(entries);

function safeDirectory(dir: string) {
  const s = lstatSync(dir, { throwIfNoEntry: false });
  if (s && (!s.isDirectory() || s.isSymbolicLink())) throw new Error("记忆目录必须为真实目录。");
}

function boundedRead(file: string, limit: number) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error("记忆文件过大或不是独立普通文件。");
  const fd = openSync(file, "r");
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > limit || opened.nlink !== 1)
      throw new Error("记忆文件发生变化。");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/** Read only the explicit, bounded packageManager field. Nothing else from
 * a repository manifest may be promoted to a project fact. */
export function manifestManager(root: string): string | undefined {
  try {
    const raw = boundedRead(path.join(root, "package.json"), 256_000);
    if (!raw) return;
    const manager = JSON.parse(raw)?.packageManager;
    if (typeof manager === "string") return /^(npm|pnpm|yarn|bun)(?:@|$)/.exec(manager)?.[1];
  } catch { /* A missing or ambiguous manifest cannot establish a conflict. */ }
}

function locations(workspace: string) {
  const root = realpathSync.native(workspace);
  const stat = statSync(root, { bigint: true });
  const id = digest(JSON.stringify([process.platform === "win32" ? root.toLowerCase() : root,
    String(stat.dev), String(stat.ino)]));
  const dir = path.join(realResolve(configHome()), "memory-trust");
  if (isInside(root, dir)) throw new Error("请将 HARNESS_HOME 设置在工作区之外。");
  safeDirectory(dir);
  safeDirectory(path.join(root, ".harness"));
  return { id, dir, file: memoryPath(root), ledger: path.join(dir, id + ".json") };
}

export function memoryState(root: string) {
  const loc = locations(root);
  const raw = boundedRead(loc.file, 40_000);
  const stored = boundedRead(loc.ledger, 160_000);
  const record: RecordFile = stored === null ? { id: loc.id, current: [], audit: [] } : JSON.parse(stored);
  if (record.id !== loc.id || !Array.isArray(record.current) || !Array.isArray(record.audit))
    throw new Error("记忆审批记录异常。");
  const pending = stored === null ? raw !== null : raw !== markdown(record.current);
  return { ...loc, raw, record, pending, revision: digest(JSON.stringify([loc.id, raw, stored])) };
}
export type MemoryState = ReturnType<typeof memoryState>;

function atomicWrite(file: string, data: string) {
  const temp = file + "." + randomUUID() + ".tmp";
  writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
  try { renameSync(temp, file); }
  catch (error) { unlinkSync(temp); throw error; }
}

// Never merge an unreviewed entry into an approved write. A crash between
// the two renames leaves a mismatch, which is quarantined on the next read.
export function commitMemory(root: string, state: MemoryState, entries: MemoryEntry[], log: MemoryLog) {
  mkdirSync(state.dir, { recursive: true, mode: 0o700 });
  safeDirectory(state.dir);
  const lock = state.ledger + ".lock";
  const fd = openSync(lock, "wx", 0o600);
  try {
    mkdirSync(path.dirname(state.file), { recursive: true });
    if (memoryState(root).revision !== state.revision) throw new Error("审批后记忆发生变化，请重新确认。");
    const { current, audit, previous } = state.record;
    const record: RecordFile = {
      id: state.id, current: entries,
      previous: log.action === "forget" ? undefined : log.action === "restore" ? previous : current,
      audit: [...audit, log].slice(-50),
    };
    atomicWrite(state.file, markdown(entries));
    if (memoryState(root).raw !== markdown(entries)) throw new Error("记忆落盘校验失败。");
    atomicWrite(state.ledger, JSON.stringify(record));
  } finally { closeSync(fd); unlinkSync(lock); }
}
