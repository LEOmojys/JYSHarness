/** Adapt MCP tools to the harness Tool interface, with auto-reconnect. */
import type { Tool, ToolResult } from "../tools/types.ts";
import type { McpClient, McpToolDefinition } from "./client.ts";
import type { Logger } from "../util/log.ts";
import { isDeepStrictEqual } from "node:util";
import { OUTPUT_PATH_KEYS } from "../tools/registry.ts";
import { redactSecrets } from "../util/redact.ts";

export function toolNameFor(server: string, tool: string): string {
  return "mcp__" + server + "__" + tool;
}

/**
 * 只在发送前重连。断线时无法确定服务端是否已完成写入，禁止重放在途请求。
 * 只读工具的重试次数和权限复核统一由 registry 管理。
 */
export async function callWithReconnect<T>(
  opts: { call: () => Promise<T>; alive: () => boolean; restart: () => Promise<void>; onRestart?: () => void },
): Promise<T> {
  if (!opts.alive()) {
    await opts.restart();
    opts.onRestart?.();
  }
  return opts.call();
}

/**
 * 一个 MCP server 的宿主：拥有客户端、能在崩溃后重建。
 * 工具只持有宿主，不直接持有进程 —— 这样重连对外是透明的。
 */
export class McpHost {
  readonly name: string;
  private client: McpClient;
  private reconnect: (signal: AbortSignal) => Promise<McpClient>;
  private lifetime = new AbortController();
  private logger: Logger;
  private checkGrant?: () => void;
  private restarting?: Promise<void>;
  get closed() { return this.lifetime.signal.aborted; }
  restarts = 0;

  // 注意：Node 的类型剥离不支持参数属性（constructor(readonly x)），
  // 所以这里必须显式声明字段再赋值。
  constructor(name: string, client: McpClient, reconnect: (signal: AbortSignal) => Promise<McpClient>, logger: Logger,
    checkGrant?: () => void) {
    this.name = name;
    this.client = client;
    this.reconnect = reconnect;
    this.logger = logger;
    this.checkGrant = checkGrant;
  }

  get current(): McpClient {
    return this.client;
  }

  get tools(): McpToolDefinition[] {
    return this.client.tools;
  }

  get serverInfo(): { name?: string; version?: string } {
    return this.client.serverInfo;
  }

  async ensureFresh(): Promise<void> {
    if (this.client.alive) return;
    await this.restart();
  }

  async restart(): Promise<void> {
    this.requireGrant();
    if (!this.restarting) this.restarting = this.replaceClient().finally(() => { this.restarting = undefined; });
    return this.restarting;
  }

  private requireGrant(): void {
    if (this.closed) throw new Error("MCP host is closed");
    try { this.checkGrant?.(); }
    catch (err) { void this.close(); throw err; }
  }

  private async replaceClient(): Promise<void> {
    this.restarts++;
    this.logger.warn("mcp " + this.name + ": restarting after crash (attempt " + this.restarts + ")");
    try {
      const previous = this.client;
      const replacement = await this.reconnect(this.lifetime.signal);
      if (this.closed) {
        await replacement.close();
        throw new Error("MCP host is closed");
      }
      // Existing wrappers retain their original schema, permissions and retry policy.
      const latest = new Map(replacement.tools.map(t => [t.name, t]));
      if (latest.size !== previous.tools.length || previous.tools.some(t => !isDeepStrictEqual(t, latest.get(t.name)))) {
        await replacement.close();
        throw new Error("MCP 工具定义已变化，请从设置重新连接并确认权限。");
      }
      this.client = replacement;
      await previous.close();
    } catch (err) {
      if (!this.closed) this.logger.warn("mcp " + this.name + ": restart failed: " + (err instanceof Error ? err.message : String(err)));
      throw err;
    }
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
    checkApproval?: () => boolean,
    operationId?: string,
  ): Promise<ToolResult> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("MCP host is closed");
    return callWithReconnect({
      // 超时必须传下去：client 默认 20s 会把工具层声明的 120s 架空
      call: () => {
        signal?.throwIfAborted();
        this.requireGrant();
        if (checkApproval?.() === false) throw new Error("MCP approval expired");
        return this.client.callTool(toolName, args, timeoutMs, signal, operationId);
      },
      alive: () => this.client.alive,
      restart: () => this.restart(),
    });
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    await Promise.allSettled([this.client.close(), this.restarting]);
  }
}

export function mcpToolsFor(host: McpHost, defs?: McpToolDefinition[], trustReadOnlyHints = false): Tool[] {
  return (defs ?? host.tools).map((def) => {
    const readOnly = trustReadOnlyHints && def.annotations?.readOnlyHint === true && def.annotations.destructiveHint !== true &&
      !OUTPUT_PATH_KEYS.some(key => Object.hasOwn(def.inputSchema?.properties ?? {}, key));
    const tool: Tool = {
      name: toolNameFor(host.name, def.name),
      mcpCwd: host.current?.cwd,
      description:
        redactSecrets(def.description || def.name) +
        "\n(MCP server: " +
        host.name +
        ")",
      inputSchema: (def.inputSchema ?? { type: "object", properties: {} }) as Tool["inputSchema"],
      isReadOnly: readOnly,
      isDestructive: def.annotations?.destructiveHint === true,
      isConcurrencySafe: () => readOnly,
      toolCheck: () => host.closed
        ? { behavior: "deny", reason: "tool_check_deny", message: "MCP 连接已关闭，请使用最新工具列表。" }
        : null,
      // MCP server 可能永远不响应（进程活着但卡住）：给它一个硬上限，
      // 否则一个坏 server 会拖死整轮会话。输出也走统一截断。
      timeoutMs: 120_000,
      maxOutputChars: 50_000,
      // 只读工具允许一次自动重试（重试写操作会重复副作用）
      retries: readOnly ? 1 : 0,
      async call(input, ctx): Promise<ToolResult> {
        try {
          return await host.callTool(def.name, input, tool.timeoutMs, ctx.signal, ctx.checkApproval, ctx.operationId);
        } catch (err) {
          return {
            content: "MCP call failed: " + (err instanceof Error ? err.message : String(err)),
            isError: true,
            metadata: { outcomeUnknown: true },
          };
        }
      },
    };
    return tool;
  });
}
