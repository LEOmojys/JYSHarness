/**
 * Append-only JSONL session store (ch.2.6 / ch.3.3).
 *
 * Append-only is what makes resume, fork and crash recovery trivial: the file
 * *is* the transcript, and a truncated tail is simply the last valid line.
 */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { redactSecrets } from "../util/redact.ts";
import { lstat, open, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { addUsage, type AssistantMessage, type Message, type Usage } from "../core/types.ts";
import { ResultArchive } from "./toolResults.ts";

export interface SessionMeta {
  id: string;
  createdAt: string;
  cwd: string;
  workspaceRoot: string;
  model: string;
  provider: string;
  permissionMode: string;
  sandboxMode: string;
}

export interface HandoffRecord {
  call: string;
  task: string;
  files: { path: string; version: string }[];
  failedTests?: number;
}

type Line =
  | ({ type: "meta" } & SessionMeta)
  | { type: "handoff"; record: HandoffRecord }
  | { type: "message"; message: Message }
  | { type: "usage"; usage: Usage }
  | { type: "note"; text: string; at: string }
  /** 压缩检查点：之后的历史以 messages 为准，之前的行只作为审计留档。 */
  | { type: "compact"; messages: Message[]; before: number; at: string };

export class SessionStore {
  private dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  results(sessionId: string, workspaceRoot: string): ResultArchive {
    return new ResultArchive(this.dir, sessionId, workspaceRoot);
  }

  /**
   * 目录不存在就建。
   *
   * 以前只有 create()/init() 建目录，append 直接 appendFile；于是"构造了 Session
   * 但没 await init()"的入口（脚本、bench、插件自带入口）会让**整段会话永不落盘**，
   * 而且只报一条 warn —— 看起来一切正常，重启后历史没了。
   */
  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  async init(): Promise<void> {
    await this.ensureDir();
  }

  private file(id: string): string {
    return path.join(this.dir, id + ".jsonl");
  }

  /** Unresolved mutations survive transcript compaction and restart. */
  operationFile(id: string, key: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || !/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid operation key");
    return path.join(this.dir, id + ".operation-" + key);
  }

  /**
   * 创建会话文件。
   *
   * **绝不覆盖已有文件**：这里以前是 writeFile（截断），于是"用同一个 id 打开一个
   * 已存在的会话、但没加载历史"（比如 --resume 忘传 resumeMessages、或某个入口只传了
   * sessionId）会把整段历史清空。转录是 append-only 的，create 也必须遵守这条。
   */
  async create(meta: SessionMeta): Promise<boolean> {
    await this.init();
    const file = this.file(meta.id);
    if (existsSync(file)) return false;
    await writeFile(file, JSON.stringify({ type: "meta", ...meta }) + "\n", "utf8");
    return true;
  }

  private async appendLine(sessionId: string, line: Line) {
    await this.ensureDir();
    const file = await open(this.file(sessionId), "a+");
    try {
      // Isolate an unfinished record without truncating a valid last line.
      const { size } = await file.stat();
      const tail = Buffer.alloc(1);
      if (size) await file.read(tail, 0, 1, size - 1);
      const separator = size && tail[0] !== 10 ? "\n" : "";
      await file.appendFile(separator + JSON.stringify(line) + "\n", "utf8");
    } finally {
      await file.close();
    }
  }

  async append(sessionId: string, message: Message): Promise<void> {
    return this.appendLine(sessionId, { type: "message", message });
  }

  /** Only for calls without a persisted assistant message (children, summaries, rejected responses). */
  async appendUsage(sessionId: string, usage: Usage) {
    return this.appendLine(sessionId, { type: "usage", usage });
  }

  async note(sessionId: string, text: string): Promise<void> {
    return this.appendLine(sessionId, { type: "note", text, at: new Date().toISOString() });
  }

  async appendHandoff(sessionId: string, record: HandoffRecord) {
    return this.appendLine(sessionId, { type: "handoff", record });
  }

  /**
   * 把压缩后的上下文写成一条检查点。
   * 追加写、不改旧行：原文仍然是可审计的，但 resume 时以检查点为准，
   * 免得一重新打开会话就把一百多 k 的原始历史重新摘要一遍。
   */
  async appendCompact(sessionId: string, messages: Message[], before: number): Promise<void> {
    return this.appendLine(sessionId, { type: "compact", messages, before, at: new Date().toISOString() });
  }

  async load(sessionId: string): Promise<{ meta: SessionMeta | null; messages: Message[]; usage: Usage; interrupted?: HandoffRecord[] }> {
    const raw = await readFile(this.file(sessionId), "utf8").catch(() => "");
    let meta: SessionMeta | null = null;
    const messages: Message[] = [];
    const pending: HandoffRecord[] = [];
    let usage: Usage = { inputTokens: 0, outputTokens: 0 };
    const count = (message: Message) => {
      const measured = (message as AssistantMessage).usage;
      if (message.role === "assistant" && measured) addUsage(usage, measured);
    };
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Line;
        if (parsed.type === "usage") {
          addUsage(usage, parsed.usage);
          continue;
        }
        // Only a trailing, unfinished tool batch can have recoverable evidence.
        if (parsed.type === "handoff") {
          if (pending.length < 8 && line.length <= 8192 && parsed.record) pending.push(parsed.record);
          continue;
        }
        if (parsed.type !== "note") pending.length = 0;
        if (parsed.type === "meta") {
          const { type, ...rest } = parsed;
          meta = rest as SessionMeta;
        } else if (parsed.type === "message") {
          messages.push(parsed.message);
          count(parsed.message);
        } else if (parsed.type === "compact") {
          // Ordinary compression changes only model context. Clear/import starts a new ledger.
          if (parsed.before === 0) {
            usage = { inputTokens: 0, outputTokens: 0 };
            parsed.messages.forEach(count);
          }
          // 检查点之后，历史从压缩后的快照重新开始。
          messages.length = 0;
          messages.push(...parsed.messages);
        }
      } catch {
        // A torn final line after a crash is expected: skip it.
      }
    }
    return { meta, messages, usage, ...(pending.length ? { interrupted: pending } : {}) };
  }

  /** Search only the original, already recorded blocks. A before=0 checkpoint
   * starts a new transcript (clear/import). Ordinary compactions keep history. */
  async search(sessionId: string, workspaceRoot: string, query: string, includeTools: boolean, signal: AbortSignal): Promise<string[]> {
    const term = query.trim().toLowerCase();
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId) || term.length < 2 || term.length > 120) return [];
    const file = this.file(sessionId);
    const stat = await lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.size === 0) return [];
    const hits: string[] = [];
    const stream = createReadStream(file, { encoding: "utf8", end: stat.size - 1, signal });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let verified = false, index = 0;
    try {
      for await (const line of lines) {
        signal.throwIfAborted();
        if (!line.trim()) continue;
        let entry: Line;
        // A malformed line could be a torn reset. Fail closed and never
        // propagate a JSON parser's fragment of a private transcript.
        try { entry = JSON.parse(line) as Line; } catch { return []; }
        if (entry.type === "meta") {
          if (verified || entry.id !== sessionId || path.resolve(entry.workspaceRoot) !== workspaceRoot) return [];
          verified = true;
          continue;
        }
        if (!verified) return [];
        if (entry.type === "compact" && entry.before === 0) {
          hits.length = 0;
          index = 0;
        }
        const originals = entry.type === "message" ? [entry.message] :
          entry.type === "compact" && entry.before === 0 ? entry.messages : [];
        for (const m of originals) {
          index++;
          if (m.isMeta) continue;
          for (const b of m.content) {
            if (b.type !== "text" && !(includeTools && b.type === "tool_result")) continue;
            const text = redactSecrets(b.type === "text" ? b.text : b.content);
            const at = text.toLowerCase().lastIndexOf(term);
            if (at < 0) continue;
            const excerpt = text.slice(Math.max(0, at - 120), at + term.length + 160);
            hits.push("#" + index + " " + (b.type === "text" ? m.role : "tool") + " " + JSON.stringify(excerpt));
            if (hits.length > 5) hits.shift();
          }
        }
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    return hits.reverse();
  }

  async list(): Promise<{ id: string; createdAt: string; preview: string }[]> {
    await this.init();
    const files = (await readdir(this.dir)).filter((f) => f.endsWith(".jsonl"));
    const out: { id: string; createdAt: string; preview: string }[] = [];
    for (const f of files) {
      const id = f.replace(/\.jsonl$/, "");
      const { meta, messages } = await this.load(id);
      const firstUser = messages.find((m) => m.role === "user" && !m.isMeta);
      // Sessions that never received a prompt (e.g. a REPL opened just to run
      // /status) are noise in the UI: skip them entirely.
      if (!firstUser) continue;
      const text = firstUser.content.map((b) => (b.type === "text" ? b.text : "")).join("").slice(0, 70);
      out.push({ id, createdAt: meta?.createdAt ?? "", preview: text });
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * 磁盘上存在的会话 id（含只有 meta 的空会话）。
   *
   * 和 list() 的区别：list() 会过滤掉"还没有第一条用户消息"的会话（列表里不该出现），
   * 但**删除判据**必须看到它们 —— 否则"还有别的会话"这件事会被低估。
   */
  async ids(): Promise<string[]> {
    await this.init();
    const files = await readdir(this.dir).catch(() => [] as string[]);
    return files.filter((f) => f.endsWith(".jsonl")).map((f) => f.replace(/\.jsonl$/, ""));
  }

  /**
   * Delete a session and its transcript backups. Returns false when nothing
   * was there, so the API can answer 404 instead of pretending it worked.
   */
  async remove(sessionId: string): Promise<boolean> {
    await this.init();
    await this.results(sessionId, this.dir).clear();
    let removed = false;
    try {
      await unlink(this.file(sessionId));
      removed = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    try {
      const files = await readdir(this.dir);
      for (const f of files) {
        if (f.startsWith(sessionId + ".transcript-") || f.startsWith(sessionId + ".operation-")) {
          await unlink(path.join(this.dir, f)).catch(() => {});
        }
      }
    } catch {
      /* directory unreadable: nothing else to clean */
    }
    return removed;
  }

  async saveTranscript(sessionId: string, messages: Message[]): Promise<string> {
    await this.init();
    const abs = path.join(this.dir, sessionId + ".transcript-" + Date.now() + ".json");
    await writeFile(abs, JSON.stringify(messages, null, 2), "utf8");
    return abs;
  }
}

export function newSessionId(): string {
  const now = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    now.getFullYear().toString() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    "-" +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds()) +
    "-" +
    Math.random().toString(36).slice(2, 8)
  );
}
