import type { QueryParams } from "./query.ts";
import type { HarnessEvent } from "./events.ts";
import type { ToolResultBlock, ToolUseBlock } from "./types.ts";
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

/** One model response. Approvals are serial, execution is bounded, results follow request order. */
export async function* executeToolBatch(
  toolUses: ToolUseBlock[],
  params: QueryParams,
  state: ToolExecutionState,
): AsyncGenerator<HarnessEvent, { results: ToolResultBlock[]; wroteSomething: boolean }> {
  const resultByCall = new Map<PreparedCall, ToolResultBlock>();
  const lookup = {
    get: (n: string) => params.preloadedToolMap.get(n),
    names: () => params.tools.map((t) => t.name),
  };
  const prepared = toolUses.map(({ id, name, input, inputError }) =>
    prepareCall(lookup, { id, name, input, inputError }),
  );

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

    // Compute the mapping once, before any tool can change its input. Only
    // concurrent, read-only calls can share an outcome, never writes.
    const unique = new Map<PreparedCall, PreparedCall[]>();
    const seen = new Map<string, PreparedCall>();
    for (const call of group.calls) {
      let original = call;
      if (batch.concurrencySafe && call.tool?.isReadOnly && !call.tool.isDestructive) {
        const key = call.request.name + ":" + stableKey(call.request.input);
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
    const outcomes = asCompleted([...unique.keys()], limit, async call => {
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
          target: writeTarget(call, params.toolContext.cwd), background: input.run_in_background === true,
        }, async queueMs => {
          // Recheck permissions and the circuit breaker after waiting, before any side effects.
          const transferable = name === "Bash" && !!params.toolContext.jobs?.onForegroundChange && params.toolContext.depth === 0 &&
            batchIndex === batches.length - 1 && unique.size === 1 && params.preloadedToolMap.has("JobOutput");
          const outcome = await timedExecute(call, params, state, transferable);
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
    });
    for await (const { item: original, value: outcome } of outcomes) {
      for (const call of unique.get(original)!) {
        const { id, name } = call.request;
        const result = original === call ? outcome.result : {
          ...outcome.result,
          metadata: { ...outcome.result.metadata, dedupedFrom: original.request.id },
        };
        resultByCall.set(call, toResultBlock(id, name, result));
        yield { type: "tool_end", id, name, result, durationMs: original === call ? outcome.durationMs : 0 };
      }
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
): Promise<{ result: ToolResult; durationMs: number }> {
  const started = Date.now();
  // 熔断：同一个工具连续失败多次后先歇一会。
  const shorted = params.toolHealth?.check(call.request.name);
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
  const result = await params.operations!.run(call, params.toolContext.cwd, operation => executeCall(call, {
    resultBudget: PRUNE_BUDGET,
    ...params.toolContext, ...operation, transferable, signal: params.signal, readRules: params.permission.rules, checkApproval: call.checkApproval,
    checkFileVersion: (path, version) => checkObservation(state.readFiles, path, version),
  }));
  if (result.metadata?.replayBlocked) return { result, durationMs: 0 };
  if (result.metadata?.permissionChanged) {
    params.approvals?.record({
      tool: call.request.name, origin: params.toolContext.depth ? "subagent" : "main",
      behavior: "deny", reason: "permission_changed"
    });
    return { result, durationMs: Date.now() - started };
  }
  if (!result.metadata?.resourceBlocked && !result.metadata?.observationBlocked && !params.signal.aborted) {
    params.toolHealth?.record(call.request.name, Boolean(result.isError));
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
