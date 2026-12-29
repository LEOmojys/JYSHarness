/**
 * MCP tools client over stdio or Streamable HTTP.
 *
 * Scope on purpose: initialize -> tools/list -> tools/call. That is the subset
 * that turns "40 tools in Claude Code" into "unbounded tools in this harness".
 * Resources/prompts/sampling can be added without touching the loop.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual } from "node:util";
import type { JSONSchema } from "../providers/types.ts";
import type { Logger } from "../util/log.ts";
import { scrubProviderKeys } from "../util/secrets.ts";
import { redactSecrets } from "../util/redact.ts";
import { McpHttp } from "./http.ts";
import type { ImageBlock } from "../core/types.ts";
import { mcpToken } from "../core/configStore.ts";
import { MAX_IMAGE_BYTES, toolImage } from "../tools/image.ts";

export interface McpServerConfig {
  command?: string;
  url?: string;
  auth?: boolean;
  images?: boolean;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: JSONSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface McpCallResult {
  content: string;
  isError: boolean;
  images?: ImageBlock[];
}

type McpContent = { type: string; text?: string; data?: string; mimeType?: string };

function imageBlock({ data, mimeType }: McpContent): ImageBlock | undefined {
  if (typeof data !== "string" || !data || data.length > MAX_IMAGE_BYTES * 4 / 3 ||
      data.length % 4 || /[^A-Za-z0-9+/=]/.test(data)) return;
  const img = toolImage(Buffer.from(data, "base64"));
  if (img && img.mediaType === mimeType && img.data === data) return img;
}

interface Pending {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/** 握手/列举用短超时；工具调用用长超时（对齐工具层的 timeoutMs）。 */
const HANDSHAKE_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 120_000;
/** 单行缓冲上限：server 不换行地灌数据时必须能自保，而不是把内存吃光。 */
const MAX_BUFFER_CHARS = 8 * 1024 * 1024;
/** 单个 server 的 stderr 最多转发这么多字节，之后只在 debug 里计数。 */
const MAX_STDERR_CHARS = 64 * 1024;
/** tools/list 分页上限，防止 server 用永不重复的 cursor 让我们无限翻。 */
const MAX_LIST_PAGES = 20;

function serverEnv(extra?: Record<string, string>) {
  const allowed = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|TMPDIR|TMP|TEMP|LANG|LC_ALL|USER|USERNAME|SHELL)$/i;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
  return scrubProviderKeys({ ...inherited, ...extra });
}

export class McpClient {
  readonly name: string;
  cwd?: string;
  private child?: ChildProcess;
  private http?: McpHttp;
  private images = false;
  private pending = new Map<number, Pending>();
  private seq = 0;
  private buffer = "";
  private closed = false;
  private stopping?: Promise<void>;
  /**
   * UTF-8 跨分帧解码器。
   *
   * 之前用 chunk.toString("utf8")：一个中文字被管道从中间切开时，
   * 两半各自解码都变成替换字符 —— 实测 "中文" 会变成 "���"。中文输出是
   * 常态，这不是边界情况。StringDecoder 会把不完整的字节留到下一次。
   */
  private decoder = new StringDecoder("utf8");
  private stderrChars = 0;
  tools: McpToolDefinition[] = [];
  serverInfo: { name?: string; version?: string } = {};

  private constructor(name: string, child?: ChildProcess) {
    this.name = name;
    if (!child) return;
    this.child = child;
    // A dying child turns every subsequent write into EPIPE; swallow those so a
    // broken MCP server never takes the whole harness down.
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdout?.on("data", (d: Buffer) => this.onData(this.decoder.write(d)));
    child.stderr?.on("data", (d: Buffer) => {
      // 有上限地转发：话多的 server 不该把终端刷满
      if (this.stderrChars > MAX_STDERR_CHARS) return;
      this.stderrChars += d.length;
      const text = d.toString("utf8").trim();
      if (text) process.stderr.write("[mcp:" + name + "] " + redactSecrets(text) + "\n");
    });
    child.on("error", err => this.fail(err));
    // The final reply can still be buffered at exit. Drain stdout first, but
    // don't wait forever if another process inherited the pipe.
    const exited = () => this.fail(new Error("MCP server " + name + " exited"));
    child.once("exit", () => {
      if (this.closed) return;
      if (child.stdout?.readableEnded || child.stdout?.destroyed) return exited();
      const timer = setTimeout(exited, 500);
      child.stdout?.once("close", () => { clearTimeout(timer); exited(); });
    });
  }

  static async connect(name: string, cfg: McpServerConfig, logger: Logger, signal?: AbortSignal): Promise<McpClient> {
    signal?.throwIfAborted();
    if (!!cfg.command === !!cfg.url) throw new Error("Specify either MCP command or URL");
    let client: McpClient;
    if (cfg.url) {
      client = new McpClient(name);
      client.http = new McpHttp(cfg.url, cfg.auth ? mcpToken(name, cfg.url) : undefined);
    } else {
      if (!cfg.command) throw new Error("Missing MCP command");
      client = new McpClient(name, spawn(cfg.command, cfg.args ?? [], {
        cwd: cfg.cwd ?? process.cwd(),
        env: serverEnv(cfg.env),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }));
      client.cwd = cfg.cwd ?? process.cwd();
    }
    client.images = cfg.images === true;
    const stop = () => { void client.close(); };
    signal?.addEventListener("abort", stop, { once: true });
    try {
      await McpClient.handshake(client, logger);
      signal?.throwIfAborted();
      return client;
    } catch (err) {
      await client.close();
      throw err;
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  private static async handshake(client: McpClient, logger: Logger): Promise<McpClient> {
    const name = client.name;
    const init = (await client.request("initialize", {
      protocolVersion: client.http ? "2025-06-18" : "2024-11-05",
      capabilities: {},
      clientInfo: { name: "JYSHarness", version: "0.2.0" },
    })) as { serverInfo?: { name?: string; version?: string } };
    client.serverInfo = init?.serverInfo ?? {};
    if (client.http) await client.http.post("notifications/initialized", {}, HANDSHAKE_TIMEOUT_MS);
    else client.notify("notifications/initialized", {});
    // 分页：MCP 的 tools/list 用 nextCursor 翻页。只取第一页的话，工具多的
    // server 会静默少掉一半工具 —— 之前就是只请求了一次。
    const collected: McpToolDefinition[] = [];
    const names = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const listed = (await client.request("tools/list", cursor ? { cursor } : {})) as {
        tools?: McpToolDefinition[];
        nextCursor?: string;
      };
      for (const tool of listed?.tools ?? []) {
        if (typeof tool?.name !== "string" || !/^[\w.-]+$/.test(tool.name) || names.has(tool.name) ||
            (tool.description !== undefined && typeof tool.description !== "string")) {
          throw new Error("MCP 返回无效或重复的工具定义。");
        }
        names.add(tool.name);
        collected.push(tool);
      }
      const next = listed?.nextCursor;
      if (!next) break;
      if (seenCursors.has(next) || page === MAX_LIST_PAGES - 1) throw new Error("MCP 工具列表未完整返回。");
      seenCursors.add(next);
      cursor = next;
    }
    client.tools = collected;
    logger.info("mcp " + name + ": " + client.tools.length + " tools");
    return client;
  }

  private onData(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    if (this.buffer.length > MAX_BUFFER_CHARS) {
      // 协议已经不可信了：继续攒只会吃光内存，直接断开并让上层看到错误。
      this.buffer = "";
      this.fail(new Error("MCP server " + this.name + " sent " + MAX_BUFFER_CHARS + "+ chars without a newline"));
      return;
    }
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg?.method === "notifications/tools/list_changed") {
        this.fail(new Error("MCP 工具列表已变化，需重新连接并核验。"));
        return;
      }
      if (typeof msg?.id === "number" && !msg.method && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    }
  }

  /** 把所有在途请求一起失败（进程死了 / 协议违规）。 */
  private fail(err: Error): void {
    for (const p of this.pending.values()) p.reject(err);
    void this.close();
  }

  private send(payload: unknown): void {
    if (this.closed) throw new Error("MCP server " + this.name + " is closed");
    this.child!.stdin!.write(JSON.stringify(payload) + "\n");
  }

  private request(method: string, params: unknown, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    const id = ++this.seq;
    if (this.http) return this.http.post(method, params, timeoutMs, id, signal);
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const cancel = (reason: string) => {
        cleanup();
        if (method === "tools/call") this.notify("notifications/cancelled", {requestId:id, reason});
        reject(new Error(reason));
      };
      const onAbort = () => cancel("MCP request aborted");
      const timer = setTimeout(() => cancel("MCP request timed out after " + timeoutMs + "ms: " + method), timeoutMs);
      this.pending.set(id, {
        method,
        resolve: value => { cleanup(); resolve(value); },
        reject: err => { cleanup(); reject(err); },
      });
      signal?.addEventListener("abort", onAbort, {once:true});
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private notify(method: string, params: unknown): void {
    try {
      this.send({ jsonrpc: "2.0", method, params });
    } catch {
      /* notifications are best-effort */
    }
  }

  /** 进程还活着吗？重连逻辑靠它判断"该不该重启"。 */
  get alive(): boolean {
    if (this.closed) return false;
    // exitCode 非 null 表示子进程已经退出但 close 回调还没跑到
    if (this.http) return !this.http.expired;
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null && !this.child.killed;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = CALL_TIMEOUT_MS,
    signal?: AbortSignal,
    operationId?: string,
  ): Promise<McpCallResult> {
    // Opt-in for servers which implement idempotency. Do not alter tool arguments.
    const params = { name: toolName, arguments: args,
      ...(operationId ? { _meta: { "jysharness/operationId": operationId } } : {}) };
    const result = (await this.request("tools/call", params, timeoutMs, signal)) as {
      content?: McpContent[];
      structuredContent?: unknown;
      isError?: boolean;
    };
    const images: ImageBlock[] = [];
    const parts = (result?.content ?? []).map(c => {
      if (c.type === "text") return c.text ?? "";
      if (c.type !== "image") return "[" + c.type + " content]";
      if (!this.images) return "[MCP image omitted: enable images for this server]";
      const img = images.length < 4 && imageBlock(c);
      if (!img) return "[MCP image omitted: invalid, unsupported or over limit]";
      images.push(img);
      return "[MCP image " + images.length + "]";
    });
    if (result?.structuredContent != null) {
      const json = JSON.stringify(result.structuredContent);
      // Some servers (including AE IMT) also send a formatted JSON text block.
      // Keep explanatory text and distinct results, but only one copy of the data.
      const duplicate = parts.findIndex(part => {
        const text = part.trim();
        if (text === json) return true;
        if (!text.startsWith("{") && !text.startsWith("[")) return false;
        try { return isDeepStrictEqual(JSON.parse(text), result.structuredContent); }
        catch { return false; }
      });
      if (duplicate < 0) parts.push(json);
      else parts[duplicate] = json;
    }
    return { content: parts.join("\n") || "(empty result)", isError: Boolean(result?.isError),
      ...(images.length ? { images } : {}) };
  }

  close(): Promise<void> {
    if (this.stopping) return this.stopping;
    for (const [id, p] of this.pending) {
      if (p.method === "tools/call") this.notify("notifications/cancelled", { requestId: id, reason: "MCP client closed" });
    }
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error("MCP client closed"));
    return this.stopping = this.child ? stopChild(this.child) : this.http?.close() ?? Promise.resolve();
  }
}

// Keep the timer referenced until cleanup finishes. Only signal our own child,
// never a process group or the desktop application the server is controlling.
function stopChild(child: ChildProcess): Promise<void> {
  const exited = () => !child.pid || child.exitCode !== null || child.signalCode !== null;
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout>;
    const finish = () => {
      clearTimeout(timer);
      child.off("exit", finish);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (!exited()) {
        process.emitWarning("未确认 MCP 子进程 " + child.pid + " 已退出，请检查进程状态。");
        child.unref();
      }
      resolve();
    };
    if (exited()) return finish();
    child.once("exit", finish);
    const terminate = (signal: "SIGTERM" | "SIGKILL") => {
      if (exited()) return finish();
      try { child.kill(signal); } catch { /* still try the next step */ }
      timer = setTimeout(signal === "SIGTERM" ? () => terminate("SIGKILL") : finish, 500);
    };
    timer = setTimeout(() => terminate("SIGTERM"), 500);
    child.stdin?.end();
  });
}
