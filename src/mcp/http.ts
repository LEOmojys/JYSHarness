/** Streamable HTTP client for MCP tool requests. No background event stream. */
import { redactSecrets } from "../util/redact.ts";

export function mcpEndpoint(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Invalid MCP URL"); }
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.username || url.password || url.hash || url.search ||
      !(url.protocol === "https:" || (url.protocol === "http:" && local))) {
    throw new Error("MCP 需要 HTTPS 或本机 HTTP 地址，请单独填写令牌，地址不能包含凭据、查询串或片段。");
  }
  return url.href;
}

const MAX_BYTES = 8 * 1024 * 1024;

async function readReply(response: Response, id: number) {
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!response.body || (type !== "text/event-stream" && type !== "application/json")) {
    await response.body?.cancel();
    throw new Error("Expected MCP JSON or SSE response");
  }
  const decode = (text: string) => {
    let msg;
    try { msg = JSON.parse(text); } catch { throw new Error("Invalid MCP JSON"); }
    if (msg?.method === "notifications/tools/list_changed") throw new ToolListChanged("MCP 工具列表已变化，需重新连接并核验。");
    if (msg?.jsonrpc !== "2.0" || msg.id !== id || msg.method) return;
    if (msg.error) throw new Error(redactSecrets(String(msg.error.message ?? "MCP RPC error")).slice(0, 500));
    if (!Object.hasOwn(msg, "result")) throw new Error("Missing MCP result");
    return msg;
  };
  const decoder = new TextDecoder();
  let size = 0, buffer = "";
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      size += value?.byteLength ?? 0;
      if (size > MAX_BYTES) throw new Error("MCP HTTP response exceeds 8 MiB");
      buffer += decoder.decode(value, { stream: !done });
      if (type === "text/event-stream") {
        // Wait for a complete SSE event, even across UTF-8 and CRLF boundaries.
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop()!;
        for (const event of events) {
          const data = event.split(/\r?\n/).filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trimStart()).join("\n");
          const reply = data && decode(data);
          if (reply) return reply.result;
        }
      } else if (done) {
        const reply = decode(buffer);
        if (reply) return reply.result;
      }
      if (done) throw new Error("Missing matching MCP response");
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

class ToolListChanged extends Error {}

export class McpHttp {
  private url: string;
  private headers: Headers;
  private lifetime = new AbortController();
  private calls = new Set<number>();
  expired = false;

  constructor(url: string, token?: string) {
    this.url = mcpEndpoint(url);
    this.headers = new Headers({ accept: "application/json, text/event-stream", "content-type": "application/json" });
    if (token) {
      if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("Invalid MCP bearer token");
      this.headers.set("authorization", "Bearer " + token);
    }
  }

  async post(method: string, params: unknown, timeout: number, id?: number, signal?: AbortSignal): Promise<unknown> {
    if (this.lifetime.signal.aborted) throw new Error("MCP client closed");
    const timer = AbortSignal.timeout(timeout);
    const abort = AbortSignal.any([this.lifetime.signal, timer, ...(signal ? [signal] : [])]);
    if (method === "tools/call" && id !== undefined) this.calls.add(id);
    try {
      const res = await fetch(this.url, {
        method: "POST", headers: this.headers, redirect: "error", signal: abort,
        body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
      });
      if (!res.ok || id === undefined) {
        await res.body?.cancel();
        if (res.status === 404 && this.headers.has("mcp-session-id")) this.expired = true;
        if (!res.ok) throw new Error("MCP HTTP " + res.status + " (" + method + ")");
        return;
      }
      const result = await readReply(res, id);
      if (method === "initialize") {
        const session = res.headers.get("mcp-session-id");
        if (session) this.headers.set("mcp-session-id", session);
        const version = result?.protocolVersion;
        if (!["2025-03-26", "2025-06-18", "2025-11-25"].includes(version)) {
          throw new Error("Unsupported MCP HTTP protocol version");
        }
        this.headers.set("mcp-protocol-version", version);
      }
      return result;
    } catch (err) {
      if (err instanceof ToolListChanged) this.expired = true;
      if (abort.aborted) {
        if (method === "tools/call" && !this.lifetime.signal.aborted) {
          void this.post("notifications/cancelled", { requestId: id }, 3000).catch(() => {});
        }
        throw new Error(timer.aborted ? "MCP request timed out: " + method : "MCP request aborted");
      }
      throw err;
    } finally {
      if (id !== undefined) this.calls.delete(id);
    }
  }

  async close() {
    if (this.lifetime.signal.aborted) return;
    const pending = [...this.calls];
    this.lifetime.abort();
    if (this.expired) return;
    // Do not race a reconnect against the previous session's DELETE. Stateless
    // endpoints and servers that don't support DELETE can still cancel by id.
    const init = { headers: this.headers, redirect: "error", signal: AbortSignal.timeout(3000) } as const;
    if (this.headers.has("mcp-session-id")) {
      const res = await fetch(this.url, { ...init, method: "DELETE" }).catch(() => undefined);
      await res?.body?.cancel().catch(() => {});
      if (res?.status !== 405) return;
    }
    await Promise.allSettled(pending.map(requestId => fetch(this.url, {
      ...init, method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } }),
    }).then(res => res.body?.cancel())));
  }
}
