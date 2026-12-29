import { createHash } from "node:crypto";
import type { QueryParams } from "./query.ts";
import type { HarnessEvent } from "./events.ts";
import type { Message, ToolResultBlock, ToolUseBlock } from "./types.ts";
import type { ToolResult } from "../tools/types.ts";
import { executeCall, partitionCalls, prepareCall, type PreparedCall } from "../tools/registry.ts";
import { matchesTool, runHooks } from "../hooks/hooks.ts";
import { decidePermission } from "../permissions/engine.ts";
import { ReadToolResult, resultHint } from "../tools/resultAccess.ts";
import type { ResultRef } from "../session/toolResults.ts";
import { needsCommandDiagnostics } from "../util/failureDiagnostics.ts";
import { asCompleted, stableKey } from "../util/async.ts";
import { redactSecrets } from "../util/redact.ts";
import { lookupHint } from "../util/excerpts.ts";
import { gateCall, toResultBlock } from "./gate.ts";
import { toolPool, ToolQueueError } from "./toolPool.ts";
import { delegationKey } from "./delegationTurn.ts";
import { AgentTool } from "../tools/agent.ts";
import { ReadTool, EditTool, WriteTool } from "../tools/fsTools.ts";
import { BashTool } from "../tools/shell.ts";
import { fullRead } from "./inputReview.ts";
import { loadSkillBody, MAX_SELECTED_SKILLS, type SkillMeta } from "./skills.ts";
import { versions } from "./inferredInputs.ts";
import { dependencies, waitForDependencies } from "./jobDependencies.ts";
import {
  checkObservation, collectWriteGroup, PRUNE_BUDGET, pruneResult, toolFeedback, writeTarget, type RepeatTracker,
} from "./toolSchedule.ts";

/** 单批并发安全工具的最大并行度。 */
const MAX_PARALLEL_TOOLS = 8;

/** 不同文件的写操作可并行的上限（同文件永远串行）。 */
const MAX_PARALLEL_WRITES = 4;

type JobAccess = Pick<QueryParams, "toolContext" | "signal" | "preloadedToolMap" | "permission" | "hooks">;

/** Implicit job reads must never bypass a user-defined read gate. */
function canReadStatus(params: JobAccess, jobId?: string): boolean {
  const toolName = jobId ? "JobOutput" : "JobList";
  const tool = params.preloadedToolMap.get(toolName);
  if (!tool?.isReadOnly || tool.toolCheck || params.hooks?.PreToolUse?.some(h => matchesTool(h, toolName))) return false;
  const input = jobId ? { job_id: jobId } : {};
  return decidePermission({ toolName, isReadOnly: true, input }, params.permission).behavior === "allow";
}

export function backgroundUpdates(params: JobAccess): string {
  const { jobs, depth } = params.toolContext;
  if (depth !== 0 || !jobs || params.signal.aborted || !canReadStatus(params)) return "";
  return jobs.takeUpdates(id => canReadStatus(params, id));
}

export interface ToolExecutionState extends RepeatTracker {
  readFiles: Map<string, string>;
  toolMs: number;
}

/** Check the entire selection before prompting for any of its capabilities. */
export async function preloadSkills(names: string[], params: QueryParams): Promise<string> {
  if (names.length > MAX_SELECTED_SKILLS) throw new Error("每次任务最多指定 " + MAX_SELECTED_SKILLS + " 个技能。");
  if (new Set(names).size !== names.length) throw new Error("请勿重复指定同一个技能。");
  const selected = names.map(name => {
    const matches = params.toolContext.skills?.filter(s => s.name === name) ?? [];
    if (!matches.length) throw new Error("技能不可用：" + name + "，请检查名称、启用状态和项目审核状态。");
    if (matches.length > 1) throw new Error("存在同名技能，请先解决名称冲突。");
    if (matches[0].invocation === "auto") throw new Error(name + " 仅允许模型自动选择。");
    return matches[0];
  });
  let content = "";
  for (const [index, skill] of selected.entries()) {
    content += (index ? "\n" : "") + await preloadSkill(skill, index, params);
    if (content.length > PRUNE_BUDGET) throw new Error("组合技能正文超出总预算，请减少技能或精简内容。");
  }
  // A later approval may have waited while an earlier file or its grant changed.
  if (selected.length > 1) for (const skill of selected) if (skill.file) loadSkillBody(skill);
  return content;
}

/** Restrict lookup to one skill so a hook cannot silently substitute another. */
async function preloadSkill(skill: SkillMeta, index: number, params: QueryParams): Promise<string> {
  const name = skill.name;
  const call: ToolUseBlock = { type: "tool_use", id: "selected-skill-" + index, name: "Skill", input: { name } };
  const events = executeToolBatch([call], {
    ...params, toolContext: { ...params.toolContext, skills: [skill], explicitSkill: name, results: undefined },
  }, { readFiles: new Map(), toolMs: 0, recentCallResults: new Map(), commandFamilies: new Map() });
  let content = "";
  for await (const event of events) {
    if (event.type !== "tool_end") continue;
    const { result } = event;
    if (result.isError) throw new Error(result.content.slice(0, 300));
    if (result.metadata?.truncated || result.content.length > PRUNE_BUDGET)
      throw new Error("技能内容超出工具结果预算，请精简或拆分后重试。");
    content = result.content;
  }
  if (!content || params.signal.aborted || params.approvals?.current() === false)
    throw new Error("加载已取消或权限已变化。");
  return content;
}

/** One model response. Approvals are serial, execution is bounded, results follow request order. */
export async function* executeToolBatch(
  toolUses: ToolUseBlock[],
  params: QueryParams,
  state: ToolExecutionState,
  visible: Message[] = [],
): AsyncGenerator<HarnessEvent, { results: ToolResultBlock[]; wroteSomething: boolean }> {
  const resultByCall = new Map<PreparedCall, ToolResultBlock>();
  const lookup = {
    get: (n: string) => params.preloadedToolMap.get(n),
    names: () => params.tools.map((t) => t.name),
  };
  const prepared = toolUses.map(({ id, name, input, inputError }) =>
    prepareCall(lookup, { id, name, input, inputError }),
  );
  params.taskBoard?.register(prepared);

  // Permissions/hooks run serially (they may prompt the user); execution
  // then partitions into independent groups bounded by serial operations.
  const approved: PreparedCall[] = [];
  for (const call of prepared) {
    const block = await gateCall(call, params).catch((err: unknown) => {
      params.approvals?.record({
        tool: call.request.name, origin: params.toolContext.depth ? "subagent" : "main",
        behavior: "deny", reason: "gate_failed"
      });
      return toResultBlock(call.request.id, call.request.name, {
        content: "Tool approval failed: " + (err instanceof Error ? err.message : String(err)), isError: true,
      });
    });
    if (block) {
      params.taskBoard?.denied(call);
      block.content = pruneResult(redactSecrets(block.content));
      resultByCall.set(call, block);
      // Blocked calls still surface in the UI: silence would look like a hang.
      yield {
        type: "tool_end",
        id: call.request.id,
        name: call.request.name,
        result: { content: block.content, isError: true },
        durationMs: 0,
      };
    } else {
      approved.push(call);
    }
  }

  const batches = partitionCalls(approved);
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex]!;
    const group = batch.concurrencySafe
      ? batch
      : collectWriteGroup(batches, batchIndex, params.toolContext.cwd, MAX_PARALLEL_WRITES);
    if ("endIndex" in group) batchIndex = group.endIndex;
    const limit = batch.concurrencySafe ? MAX_PARALLEL_TOOLS : MAX_PARALLEL_WRITES;

    // After each request passes its own gate, coalesce only identical
    // delegations in this parallel batch or shareable read-only calls.
    const unique = new Map<PreparedCall, PreparedCall[]>();
    const seen = new Map<string, PreparedCall>();
    for (const call of group.calls) {
      let original = call;
      const shareAgent = call.tool === AgentTool && call.request.input.fresh !== true;
      if (batch.concurrencySafe && (shareAgent || (call.tool?.isReadOnly && !call.tool.isDestructive))) {
        const key = call.request.name + ":" + (call.tool === AgentTool ? delegationKey(call.request.input) : stableKey(call.request.input));
        original = seen.get(key) ?? call;
        seen.set(key, original);
      }
      if (call === original) unique.set(original, [call]);
      else unique.get(original)!.push(call);
    }
    for (const { request } of unique.keys()) {
      yield { type: "tool_start", id: request.id, name: request.name, input: request.input };
      if (request.name === "Bash" && request.input.dependency_wait_ms !== 0 && params.toolContext.jobs) {
        const { cwd, jobs } = params.toolContext;
        const ids = dependencies(request.input, cwd, jobs);
        if (ids.length && canReadStatus(params) && ids.every(id => canReadStatus(params, id))) {
          const pending = ids.filter(id => {
            const job = jobs.get(id);
            return job && job.finishedAt === undefined;
          });
          if (pending.length) yield { type: "notice", level: "info", text: "正在等待前置任务 " + pending.join(", ") + "，命令尚未启动。" };
        }
      }
    }
    const run = async (call: PreparedCall) => {
      const { name, input } = call.request;
      try {
        const { jobs, cwd } = params.toolContext;
        const ids = name === "Bash" ? dependencies(input, cwd, jobs) : [];
        const started = Date.now();
        if (ids.length) {
          const allowed = () => params.approvals?.current() !== false && canReadStatus(params) && ids.every(id => canReadStatus(params, id));
          const denied = { content: "Command NOT started. Cannot verify dependencies under the current job read policy.",
            isError: true, metadata: { dependencyBlocked: true, outcomeUnknown: false } };
          if (!allowed()) return { result: denied, durationMs: 0 };
          const result = await waitForDependencies(ids, jobs,
            typeof input.dependency_wait_ms === "number" ? input.dependency_wait_ms : 30_000, params.signal);
          if (!allowed()) return { result: denied, durationMs: Date.now() - started };
          if (result) return { result, durationMs: Date.now() - started };
          const previous = call.checkApproval;
          call.checkApproval = () => allowed() && previous?.() !== false;
        }
        const dependencyMs = Date.now() - started;
        return await toolPool.run({
          owner: params.toolOwner ?? params.sessionId, name, signal: params.signal,
          agentAccess: call.tool === AgentTool ? params.toolContext.agentAccess?.(input) : undefined,
          target: writeTarget(call, params.toolContext.cwd), background: input.run_in_background === true,
        }, async queueMs => {
          // Recheck permissions and the circuit breaker after waiting, before any side effects.
          const transferable = name === "Bash" && !!params.toolContext.jobs?.onForegroundChange && params.toolContext.depth === 0 &&
            batchIndex === batches.length - 1 && unique.size === 1 && params.preloadedToolMap.has("JobOutput");
          const outcome = await timedExecute(call, params, state, transferable, visible);
          if (ids.length) {
            outcome.durationMs += dependencyMs;
            outcome.result = { ...outcome.result, metadata: { ...outcome.result.metadata, dependencies: ids, dependencyMs } };
          }
          if (queueMs) outcome.result = { ...outcome.result, metadata: { ...outcome.result.metadata, queueMs } };
          return outcome;
        });
      } catch (err) {
        if (!(err instanceof ToolQueueError)) throw err;
        return {
          result: { content: err.message, isError: true, metadata: { resourceBlocked: !params.signal.aborted } },
          durationMs: 0,
        };
      }
    };
    const calls = [...unique.keys()];
    const slots = calls.filter(c => c.tool === AgentTool && !(c.request.input.after as string[] | undefined)?.length)
      .map(c => c.request.id);
    params.taskBudget?.protect(slots);
    const outcomes = params.taskBoard ? params.taskBoard.schedule(calls, limit, run) : asCompleted(calls, limit, run);
    try {
      for await (const { item: original, value: outcome } of outcomes) {
        if (original.tool === AgentTool) params.taskBudget?.release(original.request.id);
        for (const call of unique.get(original)!) {
          const { id, name } = call.request;
          const result: ToolResult = original === call ? outcome.result : {
            ...outcome.result,
            ...(call.tool === AgentTool ? { content: "[Identical delegation shared in this batch.]\n" + outcome.result.content } : {}),
            ...(name === "Skill" && !outcome.result.isError ? { content: "Same skill as " + original.request.id + " in this batch." } : {}),
            metadata: { ...outcome.result.metadata, dedupedFrom: original.request.id, ...(call.tool === AgentTool ? { reused: true } : {}) },
          };
          resultByCall.set(call, toResultBlock(id, name, result));
          // Keep binary payloads out of event streams and tool logs.
          const { images: _images, ...eventResult } = result;
          yield { type: "tool_end", id, name, result: eventResult, durationMs: original === call ? outcome.durationMs : 0 };
        }
      }
    } finally {
      for (const id of slots) params.taskBudget?.release(id);
    }
  }
  return {
    results: prepared.map(call => resultByCall.get(call)!),
    wroteSomething: approved.some(call => call.tool?.isReadOnly !== true),
  };
}

/** Only inspect a failed, truncated result. Leave prompts, explicit hooks and
 * historical lookups to the normal model-initiated ReadToolResult path. */
async function missingDiagnostics(
  call: PreparedCall, params: QueryParams, result: ToolResult, preview: string, lookup: string,
): Promise<string> {
  const { results, jobs } = params.toolContext;
  if (!results || !lookup || params.signal.aborted) return "";
  const { name, input } = call.request;
  let ref = result.metadata?.resultRef as ResultRef | undefined;
  if (name === "JobOutput") {
    const job = jobs?.get(String(input.job_id));
    if (job?.status !== "failed" || !needsCommandDiagnostics(job.command, job.exitCode)) return "";
    ref = job.resultRef;
  } else if (name === "Bash") {
    const code = result.metadata?.exitCode;
    if (result.metadata?.outcomeUnknown || typeof code !== "number" || !needsCommandDiagnostics(String(input.command), code)) return "";
  } else if (!result.isError || name === "ReadToolResult") return "";
  if (!ref || !results.owns(ref.id) || lookup !== resultHint(ref)) return "";
  const permitted = () => {
    if (params.approvals?.current() === false || call.checkApproval?.() === false ||
        params.preloadedToolMap.get("ReadToolResult") !== ReadToolResult ||
        params.hooks?.PreToolUse?.some(h => matchesTool(h, "ReadToolResult"))) return false;
    return decidePermission({
      toolName: "ReadToolResult", isReadOnly: true, input: { result_id: ref.id },
      toolCheck: args => ReadToolResult.toolCheck!(args, params.toolContext),
    }, params.permission).behavior === "allow";
  };
  const cap = call.tool?.maxOutputChars;
  const room = Math.min(cap && cap > 0 ? cap : PRUNE_BUDGET, PRUNE_BUDGET) - preview.length - lookup.length;
  return results.supplement(ref, preview, params.signal, permitted, room);
}

async function timedExecute(
  call: PreparedCall,
  params: QueryParams,
  state: ToolExecutionState,
  transferable: boolean,
  visible: Message[],
): Promise<{ result: ToolResult; durationMs: number }> {
  const started = Date.now();
  // 熔断：同一个工具连续失败多次后先歇一会。
  // A child probing several missing files must still be able to read a valid
  // one. Separate local failures without emitting file paths in breaker text.
  const scoped = params.toolContext.depth && (call.tool === ReadTool || call.tool === WriteTool || call.tool === EditTool);
  const healthKey = scoped ? call.request.name + ":" + createHash("sha256").update(String(call.request.input.file_path)).digest("hex")
    : call.request.name;
  const shorted = params.toolHealth?.check(call.request.name, Date.now(), healthKey);
  if (shorted) {
    return {
      result: { content: "<tool_use_error>" + shorted + "</tool_use_error>", isError: true },
      durationMs: 0,
    };
  }

  if (params.signal.aborted || params.approvals?.current() === false) {
    const reason = "permission_changed";
    params.approvals?.record({ tool: call.request.name, origin: params.toolContext.depth ? "subagent" : "main", behavior: "deny", reason });
    return { result: { content: "操作已取消或权限、目标发生变化，请重新发起请求。", isError: true }, durationMs: 0 };
  }
  const gate = params.taskBoard?.reviews.gate;
  const delegate = params.toolContext.runSubagent;
  const evidence = params.inferred ?? (gate?.active ? gate : undefined);
  const root = params.toolContext.workspaceRoot;
  const test = call.tool === BashTool && !call.request.input.run_in_background
    ? gate?.startTest(String(call.request.input.command), params.toolContext.cwd, versions(root)) : undefined;
  if (call.tool === BashTool && params.handoff?.startCommand(call.request.input, params.toolContext.cwd) === false) {
    return { result: { content: "Repair required before rerunning this test. No command started.", isError: true }, durationMs: 0 };
  }
  const mutation = call.tool === EditTool || call.tool === WriteTool;
  const conflict = mutation && params.toolContext.depth > 0 ? params.progress?.conflict.bind(params.progress) : undefined;
  // MCP connections are shared. Cancel only this session's request on a policy change.
  const signal = params.approvals && call.request.name.startsWith("mcp__")
    ? AbortSignal.any([params.signal, params.approvals.signal]) : params.signal;
  const result = await params.operations!.run(call, params.toolContext.cwd, operation => executeCall(call, {
    resultBudget: PRUNE_BUDGET,
    ...params.toolContext, ...operation, transferable, signal, readRules: params.permission.rules, checkApproval: call.checkApproval,
    runSubagent: call.tool === AgentTool && delegate ? (prompt, opts) => delegate(prompt, opts, call.request.id) : delegate,
    sharedEdits: mutation ? params.toolContext.sharedEdits : undefined, onWriteConflict: conflict,
    onCommittedText: mutation
      ? (file, version, text) => {
        evidence?.observe(root, file, version, text, true);
        const fingerprint = params.progress?.commit(file, text);
        params.handoff?.commit(file, version, fingerprint);
      } : undefined,
    checkFileVersion: (path, version) => {
      const blocked = checkObservation(state.readFiles, path, version);
      if (blocked && state.readFiles.has(path)) conflict?.(path, "version");
      return blocked;
    },
  }));
  test?.(result);
  if (call.tool === BashTool) {
    const command = String(call.request.input.command);
    const counts = params.progress?.command(command, result);
    params.handoff?.commandResult(command, counts);
  }
  if (evidence && call.tool === ReadTool) {
    const read = fullRead(result, call.request.input);
    if (read) evidence.observe(root, read.file, read.version, read.text, false);
  }
  if (result.metadata?.replayBlocked) return { result, durationMs: 0 };
  if (result.metadata?.permissionChanged) {
    params.approvals?.record({
      tool: call.request.name, origin: params.toolContext.depth ? "subagent" : "main",
      behavior: "deny", reason: "permission_changed"
    });
    return { result, durationMs: Date.now() - started };
  }
  if (!result.metadata?.resourceBlocked && !result.metadata?.observationBlocked && !params.signal.aborted) {
    params.toolHealth?.record(healthKey, Boolean(result.isError));
  }

  const post = await runHooks(
    params.hooks?.PostToolUse,
    {
      event: "PostToolUse",
      sessionId: params.sessionId,
      cwd: params.toolContext.cwd,
      toolName: call.request.name,
      toolInput: call.request.input,
      toolResult: result.content,
    },
    { cwd: params.toolContext.cwd, logger: params.logger, signal: params.signal },
  );
  let content = result.content;
  // Compare only after permission, version and hook checks. A summary or a pruned
  // result is not the full playbook. Never suppress new hook feedback.
  if (call.request.name === "Skill" && !result.isError && !result.metadata?.truncated &&
      content.startsWith("<skill ") && content.endsWith("</skill>") &&
      visible.some(m => m.role === "user" && m.content.some(b =>
        b.type === "tool_result" ? !b.is_error && b.content === content :
        b.type === "text" && b.text === params.ephemeralContext && b.text.includes(content)))) {
    content = "Skill already in context. Use the existing instructions.";
  }
  // Keep the reference in the tail even when a hook adds a large diagnostic.
  const lookup = lookupHint(content);
  if (lookup) content = content.slice(0, -lookup.length);
  if (post.additionalContext) content += "\n\n[hook context] " + post.additionalContext;
  if (post.decision === "deny") content += "\n\n[hook feedback] " + (post.reason ?? "review this result");

  // 失败是单独的语义：很多钩子只关心"这条命令炸了"，不想在上百次成功里过滤。
  if (result.isError) {
    const failed = await runHooks(
      params.hooks?.PostToolUseFailure,
      {
        event: "PostToolUseFailure",
        sessionId: params.sessionId,
        cwd: params.toolContext.cwd,
        toolName: call.request.name,
        toolInput: call.request.input,
        toolResult: result.content,
      },
      { cwd: params.toolContext.cwd, logger: params.logger, signal: params.signal },
    );
    if (failed.additionalContext) content += "\n\n[failure hook] " + failed.additionalContext;
  }

  const extra = lookup && post.decision !== "deny" ? await missingDiagnostics(call, params, result, content, lookup) : "";
  const feedback = toolFeedback(state, call, content, Boolean(result.isError));
  if (feedback) content += feedback;
  if (extra) content += extra;
  if (lookup) content += lookup;
  if (!result.isError && ["Grep", "Read", "Edit", "Write"].includes(call.request.name)) {
    const observations = result.metadata?.observations as { path: string; version: string }[] | undefined;
    if (Array.isArray(observations)) for (const obs of observations) {
      if (typeof obs?.version === "string") state.readFiles.set(obs.path, obs.version);
    }
  }
  const durationMs = Date.now() - started;
  state.toolMs += durationMs;
  // Hooks can add diagnostics after the registry has sanitised the tool body.
  return { result: { ...result, content: pruneResult(redactSecrets(content)) }, durationMs };
}
