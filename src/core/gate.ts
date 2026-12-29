/**
 * 工具执行前的安全闸门：PreToolUse 钩子 + 权限管道。
 *
 * 从 query.ts 里拆出来（那个文件负责"循环怎么转"，这里负责"这一调用准不准"）。
 * 两者混在一起时，改权限逻辑要在一千行的循环里翻找，改循环又要小心别碰权限。
 */
import { runHooks } from "../hooks/hooks.ts";
import { ordinaryPrompt, decidePermission, type PermissionDecision } from "../permissions/engine.ts";
import path from "node:path";
import { realResolve } from "../sandbox/paths.ts";
import { grantKey } from "../permissions/approvals.ts";
import { validateAgainstSchema } from "../tools/types.ts";
import type { PreparedCall } from "../tools/registry.ts";
import type { ToolResult } from "../tools/types.ts";
import type { ToolResultBlock } from "./types.ts";
import type { QueryParams } from "./query.ts";
import { inspectMcpInput } from "../mcp/arguments.ts";

export function toResultBlock(id: string, _name: string, r: ToolResult): ToolResultBlock {
  return { type: "tool_result", tool_use_id: id, content: r.content, is_error: r.isError,
    ...(r.images?.length ? { images: r.images } : {}) };
}

/** PreToolUse hook + permission pipeline. Returns a blocking tool_result, or null if allowed. */
export async function gateCall(
  call: PreparedCall,
  params: QueryParams,
): Promise<ToolResultBlock | null> {
  const { request } = call;
  const origin = params.toolContext.depth > 0 ? "subagent" : "main";
  const audit = (behavior: PermissionDecision["behavior"], reason: string) =>
    params.approvals?.record({ tool: request.name, origin, behavior, reason });
  if (call.errorResult || call.validationError) {
    const content = call.errorResult?.content ?? "<tool_use_error>" + call.validationError + "</tool_use_error>";
    return { type: "tool_result", tool_use_id: request.id, content, is_error: true };
  }
  if (params.prerequisitesCurrent?.() === false) {
    return { type: "tool_result", tool_use_id: request.id, is_error: true,
      content: "Prerequisite changed. Tool not started. Redelegate after rechecking the prerequisite." };
  }
  let tool = call.tool!;

  // Layer 3: PreToolUse hooks.
  const pre = await runHooks(
    params.hooks?.PreToolUse,
    {
      event: "PreToolUse",
      sessionId: params.sessionId,
      cwd: params.toolContext.cwd,
      toolName: request.name,
      toolInput: request.name === "Agent" ? structuredClone(request.input) : request.input,
    },
    { cwd: params.toolContext.cwd, logger: params.logger, signal: params.signal },
  );
  if (params.signal.aborted) {
    return {
      type: "tool_result",
      tool_use_id: request.id,
      content: "<tool_use_error>Tool call cancelled before execution.</tool_use_error>",
      is_error: true,
    };
  }
  if (pre.decision === "deny") {
    audit("deny", "hook_deny");
    return {
      type: "tool_result",
      tool_use_id: request.id,
      content: "<tool_use_error>Blocked by PreToolUse hook: " + (pre.reason ?? "unspecified") + "</tool_use_error>",
      is_error: true,
    };
  }
  if (pre.updatedInput) {
    const next = { ...request.input, ...pre.updatedInput };
    if (request.name === "Agent" && (["scope", "type", "constraints", "acceptance_criteria", "fresh"].some(
      key => request.input[key] !== undefined && JSON.stringify(request.input[key]) !== JSON.stringify(next[key])) ||
      ["task_id", "after", "watch", "recover"].some(key => JSON.stringify(request.input[key]) !== JSON.stringify(next[key])))) {
      audit("deny", "hook_deny");
      return { type: "tool_result", tool_use_id: request.id, is_error: true,
        content: "PreToolUse cannot replace an existing delegation boundary or acceptance criteria." };
    }
    // hook 改完参数必须重新过一遍 schema/validate。prepareCall 校验的是**原始**输入，
    // 之后没有第二道关，于是 hook 能把 `{file_path: ["a"]}` / `{command: {}}` 这类
    // 非法值直接送进工具，表现成 "Tool threw an error" 而不是可纠正的 tool_use_error。
    const schemaError = validateAgainstSchema(tool.inputSchema, next);
    const customError = schemaError ? null : (tool.validate?.(next) ?? null);
    const invalid = schemaError ?? customError;
    if (invalid) {
      return {
        type: "tool_result",
        tool_use_id: request.id,
        content: "<tool_use_error>PreToolUse hook produced an invalid input: " + invalid + "</tool_use_error>",
        is_error: true,
      };
    }
    request.input = next;
    call.concurrencySafe = tool.isConcurrencySafe(next);
  }

  // Use the final, post-hook arguments for scheduling, the operation ledger
  // and retry policy as well as the permission decision.
  const mcp = request.name.startsWith("mcp__") ? inspectMcpInput(request.name, request.input) : undefined;
  if (mcp?.writes && tool.isReadOnly) {
    tool = call.tool = { ...tool, isReadOnly: false, retries: 0 };
    call.concurrencySafe = false;
  }
  const cwd = params.toolContext.cwd;
  if (request.name === "Bash" && params.handoff?.allowsCommand(request.input) === false) {
    audit("deny", "tool_check_deny");
    return { type: "tool_result", tool_use_id: request.id, is_error: true,
      content: "Recovery only permits one foreground rerun of the original failed test after a new repair." };
  }
  if (request.name === "Bash" && request.input.depends_on === undefined && typeof request.input.command === "string") {
    const prior = params.operations?.commandDependencies(cwd, request.input.command);
    if (prior) request.input = { ...request.input, depends_on: prior };
  }
  const paths = () => {
    const raw = request.name === "Glob" ? request.input.path || cwd
      : request.name === "Grep" ? request.input.path || params.permission.workspaceRoot
      : request.input.file_path || request.input.path || request.input.outPath || request.input.outputPath || request.input.output_path;
    if (typeof raw !== "string" || !raw) return undefined;
    const requested = path.resolve(cwd, raw);
    return { requested, resolved: realResolve(requested), realRoot: realResolve(params.permission.workspaceRoot) };
  };
  const target = mcp ? undefined : paths();
  const mcpTargets = () => mcp && !mcp.invalid ? mcp.paths.map(({ raw }) => {
    const requested = path.resolve(tool.mcpCwd ?? cwd, raw);
    return { requested, resolved: realResolve(requested) };
  }) : undefined;
  const reviewed = mcpTargets();
  const evaluate = () => decidePermission(
    {
      toolName: request.name,
      input: request.input,
      isReadOnly: tool.isReadOnly,
      isDestructive: tool.isDestructive,
      hookAsk: pre.decision === "ask" ? pre.reason || "执行前钩子要求确认。" : undefined,
      paths: target,
      mcpTargets: reviewed,
      toolCheck: tool.toolCheck ? (input) => tool.toolCheck!(input, params.toolContext) : undefined,
    },
    params.permission,
  );

  const initial = evaluate();
  const replay = initial.behavior !== "deny" ? await params.operations?.review(call, cwd) : undefined;
  if (replay?.deny || (replay?.confirm && (params.permission.approvalPolicy === "never" || params.permission.mode === "dontAsk"))) {
    audit("deny", "replay_blocked");
    return { type: "tool_result", tool_use_id: request.id, is_error: true,
      content: replay.deny ?? "上次操作可能已生效，需要单独确认。当前策略不允许审批，已停止重试。" };
  }
  const decision: PermissionDecision = replay?.confirm ? {
    behavior: "ask", reason: "uncertain_retry", canRemember: false,
    message: "上次相同操作可能已经生效，重试可能重复写入或扣费。请先核实，仅在确认需要重试时允许本次操作。" +
      (initial.behavior === "ask" ? " " + initial.message : ""),
  } : initial;
  const key = grantKey(cwd, request.name, request.input, mcp ? JSON.stringify(reviewed) : target?.resolved);
  const unchanged = () => params.approvals?.current() !== false &&
    key === grantKey(cwd, request.name, request.input, mcp ? JSON.stringify(mcpTargets()) : paths()?.resolved);
  // A decision may wait on a user, another tool in this batch or both.
  call.checkApproval = () => {
    try {
      if (!unchanged() || params.prerequisitesCurrent?.() === false) return false;
      const now = evaluate();
      return now.behavior !== "deny" && now.behavior === initial.behavior &&
        now.reason === initial.reason && now.message === initial.message &&
        now.memoryRevision === initial.memoryRevision;
    } catch {
      return false;
    }
  };

  let final = decision;
  let reason: string = decision.reason;
  if (params.approvals?.current() === false) {
    final = { behavior: "deny", reason: "tool_check_deny", message: "权限已更新，请重新发起任务。" };
    reason = "permission_changed";
  } else if (decision.behavior === "ask") {
    const reusable = !!params.approvals && origin === "main" &&
      ordinaryPrompt(decision) &&
      ["Bash", "PowerShell", "Write", "Edit", "NotebookEdit"].includes(request.name);
    const grant = reusable && params.approvals?.lookup(key);
    if (grant) {
      final = { ...decision, behavior: "allow" };
      reason = grant + "_grant";
    } else {
      audit("ask", decision.reason);
      const outcome = await params.approve({
        toolName: request.name, input: request.input, decision: { ...decision, canRemember: reusable },
        origin: origin === "subagent" ? "subagent" : undefined,
      });
      if (params.signal.aborted) {
        audit("deny", "approval_cancelled");
        return { type: "tool_result", tool_use_id: request.id, is_error: true,
          content: "<tool_use_error>Tool call cancelled during approval.</tool_use_error>" };
      }
      if (!call.checkApproval()) {
        audit("deny", "approval_expired");
        return { type: "tool_result", tool_use_id: request.id, is_error: true,
          content: "<tool_use_error>权限或目标已变化，审批已失效，请重新发起任务。</tool_use_error>" };
      }
      if (outcome === "allow" || (!replay?.confirm && (outcome === "task" || outcome === "always"))) {
        if (replay?.confirm) call.confirmedAttempt = replay.confirm;
        const scope = reusable && outcome !== "allow" ? (outcome === "task" ? "task" : "session") : "once";
        if (scope !== "once") params.approvals?.remember(scope, key);
        if (scope === "session") params.onAlwaysAllow?.(request.name, request.input);
        final = { ...decision, behavior: "allow" };
        if (request.name === "Memory") call.approvedMemoryRevision = decision.memoryRevision;
        reason = "approved_" + scope;
      } else {
        final = { behavior: "deny", reason: "rule_deny", message: "rejected by user" };
        reason = "approval_denied";
      }
    }
  }
  audit(final.behavior, reason);
  if (final.behavior === "deny") {
    return {
      type: "tool_result",
      tool_use_id: request.id,
      content:
        "<tool_use_error>Permission denied for " +
        request.name +
        ": " +
        final.message +
        " [" +
        final.reason +
        "] Do not retry the same call; adjust your approach or ask the user.</tool_use_error>",
      is_error: true,
    };
  }
  if (request.name === "Bash" && typeof request.input.command === "string" && Array.isArray(request.input.depends_on)) {
    params.operations?.commandDependencies(cwd, request.input.command, request.input.depends_on);
  }
  return null;
}
