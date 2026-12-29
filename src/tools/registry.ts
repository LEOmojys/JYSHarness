/**
 * Tool registry & pool assembly (ch.4.2 / 4.3).
 *
 * Built-in tools are sorted by name and placed first so the serialised tool
 * block is a stable prefix — that is what keeps prompt caching effective when
 * MCP/extension tools are added or removed.
 */
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PermissionDecision } from "../permissions/engine.ts";
import type { Tool, ToolResult, ToolContext } from "./types.ts";
import { guardPath } from "../sandbox/paths.ts";
import { inspectMcpInput } from "../mcp/arguments.ts";
import { redactSecrets } from "../util/redact.ts";
import { resultHint } from "./resultAccess.ts";
import { DEFAULT_MAX_OUTPUT_CHARS, truncateOutput, validateAgainstSchema } from "./types.ts";

/**
 * 给插件/扩展工具兜底加路径守卫。
 *
 * 为什么必须在框架层做：插件工具直接调 `api.registerTool({...})`，如果作者忘了写
 * `toolCheck`，它的写入就**完全绕过** `guardPath` —— 插件能写工作区外，而内置 Write 不能。
 * 这种"能力因作者是否细心而不同"的差异，等于把沙箱承诺交给了第三方自觉。
 *
 * 做法：工具 schema 里出现常见的路径参数名、在工具自己的检查之外加一个
 * 基于 `guardPath` 的校验；只校验"看起来像路径"的参数，避免误伤普通字符串参数。
 */
export const OUTPUT_PATH_KEYS = ["outPath", "outputPath", "output_path"];
const PATH_INPUT_KEYS = ["file_path", "path", "target", "dest", "file", "filename", ...OUTPUT_PATH_KEYS];

export function withDefaultsPathGuard(tool: Tool): Tool {
  const props = (tool.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  const keys = PATH_INPUT_KEYS.filter((key) => Object.hasOwn(props, key));
  const mcp = tool.name.startsWith("mcp__");
  if (!keys.length && !mcp) return tool;
  const access: "read" | "write" = tool.isReadOnly ? "read" : "write";
  return {
    ...tool,
    toolCheck: (input, ctx) => {
      let approval: PermissionDecision | null = null;
      const inspected = mcp ? inspectMcpInput(tool.name, input) : undefined;
      if (inspected?.invalid) return { behavior: "deny", reason: "tool_check_deny", message: "MCP 参数超出检查上限。" };
      const paths = inspected?.paths ?? keys.map(key => ({ raw: input[key], output: OUTPUT_PATH_KEYS.includes(key) }));
      for (const { raw, output } of paths) {
        if (typeof raw !== "string" || !raw.trim()) continue;
        const { decision } = guardPath(path.resolve(tool.mcpCwd ?? ctx.cwd, raw), {
          access: output || inspected?.writes ? "write" : access, policy: ctx.sandbox,
        });
        if (decision?.behavior === "deny") return decision;
        if (decision?.behavior === "ask") approval ??= decision;
      }
      const custom = tool.toolCheck?.(input, ctx);
      if (custom?.behavior === "deny") return custom;
      return approval ?? custom ?? null;
    },
  };
}
export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(tool: Tool): this {
    if (this.tools.has(tool.name)) throw new Error("duplicate tool name: " + tool.name);
    this.tools.set(tool.name, tool);
    return this;
  }

  registerAll(tools: Tool[]): this {
    for (const t of tools) this.register(t);
    return this;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /** Built-ins first (sorted), extension tools appended (sorted), deduped. */
  assemble(extensionTools: Tool[] = []): Tool[] {
    const builtin = [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
    // 扩展工具（插件/MCP）统一兜底路径守卫：作者没写 toolCheck 也不能绕过沙箱
    const ext = extensionTools.map((t) => withDefaultsPathGuard(t)).sort((a, b) => a.name.localeCompare(b.name));
    const seen = new Set<string>();
    const out: Tool[] = [];
    for (const t of [...builtin, ...ext]) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      out.push(t);
    }
    return out;
  }
}

export interface ToolCallRequest {
  id: string;
  name: string;
  input: Record<string, unknown>;
  inputError?: string;
}

/** A resolved call: either executable or a pre-baked error result. */
export interface PreparedCall {
  /** The previous attempt explicitly confirmed at the permission gate. */
  confirmedAttempt?: string;
  /** Re-check after earlier calls and approvals in the same batch. */
  checkApproval?: () => boolean;
  approvedMemoryRevision?: string;
  request: ToolCallRequest;
  tool?: Tool;
  errorResult?: ToolResult;
  concurrencySafe: boolean;
  validationError?: string;
}

export interface ToolLookup {
  get(name: string): Tool | undefined;
  names(): string[];
}

export function prepareCall(registry: ToolLookup, request: ToolCallRequest): PreparedCall {
  if (request.inputError) return { request, concurrencySafe: false, validationError: request.inputError };
  const tool = registry.get(request.name);
  if (!tool) {
    return {
      request,
      concurrencySafe: true,
      errorResult: {
        content:
          "<tool_use_error>No such tool: " +
          request.name +
          ". Available tools: " +
          registry.names().join(", ") +
          "</tool_use_error>",
        isError: true,
      },
    };
  }
  try {
    const error = validateAgainstSchema(tool.inputSchema, request.input) ?? tool.validate?.(request.input);
    if (error) return { request, tool, concurrencySafe: false, validationError: error };
    return { request, tool, concurrencySafe: tool.isConcurrencySafe(request.input) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { request, tool, concurrencySafe: false, validationError: "Tool preparation failed: " + redactSecrets(message) };
  }
}

export interface CallBatch {
  concurrencySafe: boolean;
  calls: PreparedCall[];
}

/**
 * Partition a tool-use batch into runs: consecutive concurrency-safe calls are
 * grouped (executed in parallel), everything else becomes a serial run of one.
 * Input: [Read a, Read b, Write c, Read d]
 * Output: [[Read a, Read b], [Write c], [Read d]]
 */
export function partitionCalls(calls: PreparedCall[]): CallBatch[] {
  const batches: CallBatch[] = [];
  for (const call of calls) {
    const safe = call.concurrencySafe && !call.errorResult && !call.validationError;
    const last = batches[batches.length - 1];
    if (safe && last && last.concurrencySafe) last.calls.push(call);
    else batches.push({ concurrencySafe: safe, calls: [call] });
  }
  return batches;
}

/**
 * 只给"可能永远不返回"的工具加超时（WebFetch、MCP）。
 * 到点先固定超时结果，再用 abort 通知工具自行收尾，避免把超时误报成用户取消。
 */
async function runWithTimeout(tool: Tool, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  ctx.signal.throwIfAborted();
  const timeout = tool.timeoutMs && tool.timeoutMs > 0 ? tool.timeoutMs : undefined;
  // Untimed mutations must finish their own cleanup before the next write can start.
  if (!timeout && (!tool.isReadOnly || tool.isDestructive)) return tool.call(input, ctx);
  const controller = new AbortController();
  let finish!: (result: ToolResult) => void;
  const stopped = new Promise<ToolResult>(resolve => { finish = resolve; });
  const stop = (content: string) => {
    finish({ content, isError: true, metadata: ctx.operationId ? { outcomeUnknown: true } : undefined });
    controller.abort();
  };
  const onAbort = () => stop("Tool execution aborted by user.");
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  const timer = timeout && setTimeout(() => stop("timed out after " + timeout + "ms: " + tool.name), timeout);
  try {
    return await Promise.race([
      stopped,
      tool.call(input, { ...ctx, signal: controller.signal }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
  }
}

export async function executeCall(
  call: PreparedCall,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (call.errorResult) return call.errorResult;
  if (call.validationError) {
    return {
      content: "<tool_use_error>" + call.validationError + "</tool_use_error>",
      isError: true,
    };
  }
  const tool = call.tool!;
  if (ctx.signal.aborted) return {
    content: "Tool execution aborted by user.", isError: true, metadata: { outcomeUnknown: false },
  };
  const checkpoints = ctx.checkpoints;
  // 检查点帧跟着这次调用走：并发（比如两个子 Agent 同时写文件）各自一帧，
  // 不会互相清空。修复前这里是实例级单帧，会导致某个文件的改动直接不可 undo。
  const frame = checkpoints?.beginCall();
  // 只读工具允许自动重试：超时 / 抛错都是一次就放弃太脆。
  const retries = tool.isReadOnly && !tool.isDestructive && Number.isSafeInteger(tool.retries)
    ? Math.min(3, Math.max(0, tool.retries!)) : 0;
  const checkApproval = call.checkApproval ?? ctx.checkApproval;
  const runTool = () => runWithTimeout(tool, call.request.input, {
    ...ctx, results: tool.name === "Bash" || tool.name === "ReadToolResult" ? ctx.results : undefined,
    checkApproval, approvedMemoryRevision: call.approvedMemoryRevision ?? ctx.approvedMemoryRevision,
  });
  const runInFrame = frame && checkpoints ? () => checkpoints.track(frame, runTool) : runTool;
  let committed = false;
  try {
    let attempt = 0;
    let result: ToolResult;
    for (;;) {
      if (attempt) await delay(120 * attempt, undefined, { signal: ctx.signal });
      ctx.signal.throwIfAborted();
      if (checkApproval?.() === false) {
        result = { content: "Permission or target changed before execution.", isError: true, metadata: { permissionChanged: true } };
        break;
      }
      result = await runInFrame().catch((err: unknown): ToolResult => ({
        content: "Tool threw an error: " + (err instanceof Error ? err.message : String(err)),
        isError: true,
        metadata: ctx.operationId ? { outcomeUnknown: true } : undefined,
      }));
      if (typeof result?.content !== "string") result = { content: "Invalid tool result: expected text content.", isError: true, metadata: { outcomeUnknown: true } };
      if (!result.isError || attempt >= retries || result.metadata?.resourceBlocked) break;
      attempt++;
    }
    if (attempt > 0 && !result.isError) {
      result = { ...result, metadata: { ...(result.metadata ?? {}), retriedAfterError: attempt } };
    }
    committed = true;
    const changes = checkpoints?.commitCall(frame) ?? [];
    if (changes.length) {
      // Tag with the call id so the UI can re-attach diffs after a reload.
      const tagged = changes.map((c) => ({ ...c, toolUseId: call.request.id }));
      result = { ...result, metadata: { ...(result.metadata ?? {}), changes: tagged } };
    }
    // 单一出口做输出截断：任何工具（含 MCP、插件）都逃不掉。
    const cap = tool.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    // Mask before truncating: a tail could otherwise lose the field name.
    const masked = redactSecrets(result.content);
    const clipped = truncateOutput(masked, cap);
    if (ctx.results && (clipped.truncated || masked.length > (ctx.resultBudget ?? 20_000)) &&
        !["Bash", "JobOutput", "ReadToolResult"].includes(tool.name)) {
      // Keep archival errors outside the tool's outcome, especially for writes.
      const output = ctx.results.capture(0);
      await output.write(masked);
      const ref = await output.finish();
      if (ref) {
        clipped.content = truncateOutput(masked, Math.min(6_000, cap > 0 ? cap : 6_000)).content + resultHint(ref);
        result = { ...result, metadata: { ...result.metadata, resultRef: ref } };
      } else {
        clipped.content += "\n[Long output could not be saved for lookup.]";
      }
    }
    if (clipped.truncated) {
      return {
        ...result,
        content: clipped.content,
        metadata: { ...(result.metadata ?? {}), truncated: { limit: cap, original: result.content.length } },
      };
    }
    return clipped.content === result.content ? result : { ...result, content: clipped.content };
  } catch (err) {
    if (!committed) checkpoints?.commitCall(frame);
    const message = err instanceof Error ? err.message : String(err);
    if (ctx.signal.aborted || message.toLowerCase().includes("abort")) {
      return { content: "Tool execution aborted by user.", isError: true, metadata: { outcomeUnknown: true } };
    }
    return { content: "Tool threw an error: " + redactSecrets(message), isError: true, metadata: { outcomeUnknown: true } };
  }
}
