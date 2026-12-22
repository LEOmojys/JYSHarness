/**
 * The agent loop (ch.3). Async generator so every intermediate state is
 * observable; while(true) with explicit continue sites so recovery paths are
 * natural retries rather than nested special cases.
 *
 * Structure:
 *   1. proactive compaction
 *   2. stream the model call
 *   3. recover from provider errors (413 / max_tokens / transient)
 *   4. execute tools (parallel read batches, serial write batches)
 *   5. stop hooks, then either continue or terminate
 */
import {
  checkObservation, collectWriteGroup, pushMetaNote, PRUNE_BUDGET,
  pruneResult, recordObservation, timingEvent, toolFeedback,
} from "./toolSchedule.ts";
import type { AssistantMessage, Message, ToolResultBlock, ToolUseBlock, Usage } from "./types.ts";
import { toolResultMessage } from "./types.ts";
import type { TaskApprovals } from "../permissions/approvals.ts";
import { gateCall, toResultBlock } from "./gate.ts";
import { mapWithLimit, stableKey } from "../util/async.ts";
import { estimatorFor, estimateMessagesTokens, estimateToolTokens, extendedBudget, type MeasuredPrefix, type TokenCalibrator } from "../util/tokens.ts";
import { outputBudget, outputCap, windowFor } from "../context/limits.ts";
import { projectModelHistory } from "../context/modelHistory.ts";
import { redactSecrets } from "../util/redact.ts";
import type { ToolHealth } from "./toolHealth.ts";
import type { ModelProvider, ProviderError } from "../providers/types.ts";
import { ProviderError as PE } from "../providers/types.ts";
import {
  applySummary,
  compactCheap,
  snip,
  splitForSummary,
  contextTokens,
  summarizeTranscript,
  DEFAULT_COMPACTION,
  deriveCompaction,
  type CompactionConfig,
} from "../context/compaction.ts";
import type { Tool, ToolContext, ToolResult } from "../tools/types.ts";
import { executeCall, partitionCalls, prepareCall, type PreparedCall } from "../tools/registry.ts";
import type { DecisionContext, PermissionDecision } from "../permissions/engine.ts";
import { runHooks, type HookDefinition, type HookEvent } from "../hooks/hooks.ts";
import type { Logger } from "../util/log.ts";

// 契约定义在 events.ts；这里既要 re-export，也要把它们带进本文件的作用域。
// 之前只 re-export，导致本文件里 HarnessEvent/TerminalReason 其实是"未定义标识符"，
// 只在类型位置出现才没炸 —— 类型检查一眼就指出来了。
import type { ApprovalOutcome, HarnessEvent, TerminalReason } from "./events.ts";
export type { ApprovalOutcome, HarnessEvent, TerminalReason } from "./events.ts";

export interface QueryParams {
  provider: ModelProvider;
  model: string;
  systemPrompt: string;
  messages: Message[];
  tools: Tool[];
  preloadedToolMap: Map<string, Tool>;
  permission: DecisionContext;
  approvals?: TaskApprovals;
  toolContext: ToolContext;
  hooks?: Partial<Record<HookEvent, HookDefinition[]>>;
  logger: Logger;
  sessionId: string;
  maxTurns: number;
  maxTokens: number;
  temperature?: number;
  compaction?: CompactionConfig;
  /** Model context window in tokens. */
  contextWindow?: number;
  /**
   * 备用模型：主模型不可用时（认证失败、限流耗尽、5xx）切一次。
   * 同一 provider 内换模型 —— 跨厂商需要独立的 Key/BaseURL，不做假配置。
   */
  fallback?: { provider: ModelProvider; model: string; contextWindow?: number };
  /** 连续失败的工具会被短路一段时间（会话级状态）。 */
  toolHealth?: ToolHealth;
  /**
   * 每轮都会变、但**不该进系统提示**的上下文（日期、git 状态）。
   * 从本轮用户消息传入，不写入转录，并在本轮工具循环中保持位置稳定。
   */
  ephemeralContext?: string;
  /** 估算器校准（会话级）：用真实 inputTokens 修正压缩阈值。 */
  calibrator?: TokenCalibrator;
  /**
   * 是否允许向服务商请求**精确** token 计数（默认 auto）。
   * auto = 只在接近阈值时问一次，避免每轮都多一次网络往返。
   */
  countTokens?: "auto" | "off";
  signal: AbortSignal;
  /** Ask the user. The CLI implements this; tests can auto-answer. */
  approve: (args: {
    toolName: string;
    input: Record<string, unknown>;
    decision: PermissionDecision;
    /** 谁发起的：子 Agent 的审批要在弹窗里标出来，否则用户不知道自己在批准谁。 */
    origin?: "subagent";
  }) => Promise<ApprovalOutcome>;
  /** Called when the user picks "always", so the caller can persist a rule. */
  onAlwaysAllow?: (toolName: string, input: Record<string, unknown>) => void;
  /** Persist a message as soon as it is produced (resume/crash safety). */
  persist?: (message: Message) => void;
  /** Mirror the loop state (compaction changes it out-of-band). */
  onState?: (messages: Message[]) => void;
}

interface LoopState {
  messages: Message[];
  turnCount: number;
  maxTokensOverride: number | undefined;
  maxTokensRecovery: number;
  hasAttemptedReactiveCompact: boolean;
  /** 空回复重试次数（provider 返回 0 个内容块）。 */
  emptyResponses: number;
  /** Stop Hook 连续阻止次数：防止"钩子永远不满意"烧掉全部轮次。 */
  stopHookDenials: number;
  /** 本轮是否已经切到备用模型（只切一次，避免来回横跳）。 */
  usingFallback: boolean;
  /** 上一轮响应回报的真实 inputTokens（0 = 还没有）。估算偏低时用它兜底。 */
  lastInputTokens: number;
  /** 上一轮请求时的估算值（用于校准）。 */
  lastEstimate: number;
  /** 本轮是否已经向服务商要过精确计数（每轮最多一次）。 */
  countedThisTurn: boolean;
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  totalCacheCreation: number;
  modelMs: number;
  toolMs: number;
  ttftTotal: number;
  ttftCount: number;
  steps: number;
  /** 同一工具调用的连续相同结果，用于提示模型停止无效循环。 */
  recentCallResults: Map<string, { fingerprint: string; count: number }>;
  /** 验证命令族计数（git status/pytest 等），用于族级重复提示。 */
  commandFamilies: Map<string, number>;
  /** 连续多少个只读步骤没有产生任何写入。 */
  readOnlyStreak: number;
  readFiles: Map<string, { mtimeMs: number; size: number }>; // 已观察文件（先读后写）
  budgetNudgeSent: boolean;
}

const MAX_OUTPUT_RECOVERY = 3;
const MAX_STOP_HOOK_DENIALS = 3;
/** 单批只读工具的最大并行度。 */
const MAX_PARALLEL_TOOLS = 8;
/** 不同文件的写操作可并行的上限（同文件永远串行）。 */
const MAX_PARALLEL_WRITES = 4;
const ESCALATED_MAX_TOKENS = 32_000;
const MAX_TRANSIENT_RETRIES = 3;

export async function* queryLoop(params: QueryParams): AsyncGenerator<HarnessEvent, TerminalReason> {
  let activeWindow = windowFor(params.provider, params.model, params.contextWindow);
  let compactionCfg = params.compaction ?? deriveCompaction(activeWindow);
  let calibrator = params.calibrator;
  // 这两个是"当前生效"的模型，切备用时只改它们，不动 params。
  let activeProvider = params.provider;
  let activeModel = params.model;
  let state: LoopState = {
    messages: params.messages,
    turnCount: 0,
    maxTokensOverride: undefined,
    maxTokensRecovery: 0,
    hasAttemptedReactiveCompact: false,
    emptyResponses: 0,
    stopHookDenials: 0,
    usingFallback: false,
    lastInputTokens: 0,
    lastEstimate: 0,
    countedThisTurn: false,
    totalInput: 0,
    totalCacheRead: 0,
    totalCacheCreation: 0,
    modelMs: 0,
    toolMs: 0,
    ttftTotal: 0,
    ttftCount: 0,
    steps: 0,
    totalOutput: 0,
    recentCallResults: new Map(),
    commandFamilies: new Map(),
    readOnlyStreak: 0, readFiles: new Map(),
    budgetNudgeSent: false };

  const requestTools = params.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  let estimate = estimatorFor(activeProvider.id, activeModel);
  const overhead = () => estimate(params.systemPrompt) + estimateToolTokens(requestTools, estimate);
  let overheadTokens = overhead();
  // Messages are replaced, never edited in place. Recount only new blocks.
  let costs = new WeakMap<Message, number>();
  const budget = (messages: Message[]) => {
    let tokens = overheadTokens;
    for (const m of messages) {
      let cost = costs.get(m);
      if (cost === undefined) {
        cost = estimateMessagesTokens([m], estimate);
        if (activeProvider.id === "deepseek" && requestTools.length) for (const b of m.content) {
          if (b.type === "thinking" && b.deepseekToolModel === activeModel) cost += estimate(b.text);
        }
        costs.set(m, cost);
      }
      tokens += cost;
    }
    return tokens;
  };
  const runtimeAnchor = params.messages.at(-1);
  const attached = new WeakMap<Message, Message>();
  const attach = (view: Message[]) => withEphemeral(view, params.ephemeralContext, runtimeAnchor, attached);
  // A cache hit still occupies the full window. Reuse the measured size only
  // for an unchanged request prefix, never its old ratio for a cheaper suffix.
  let previous: MeasuredPrefix | undefined;
  // Reuse only the excerpts actually needed by a 413 retry. The next tool's
  // fresh evidence should remain intact, and no excerpt belongs in storage.
  const overflowView = new WeakMap<Message, Message>();

  // A query-local immutable view, never stored in the transcript. Keep the
  // prefix unchanged across appends; reproject only on actual window pressure.
  let frozen = new WeakMap<Message, Message>();
  let projectedOnce = false;
  const prepareMessages = (history: Message[]) => {
    const messages = state.hasAttemptedReactiveCompact ? history.map(m => overflowView.get(m) ?? m) : history;
    // Rewriting old results invalidates the rest of a cached prefix. For
    // DeepSeek, keep that prefix (and its evidence) when there is headroom.
    // Keep the existing projection and hard overflow recovery under pressure.
    if (activeProvider.id !== "deepseek") return attach(projectModelHistory(messages));
    const view = projectedOnce ? messages.map(m => frozen.get(m) ?? m) : messages;
    // At the start of a query, shrink a long restored history before sending it.
    // During the tool loop the provider has already cached this prefix. Keep
    // appending until the soft limit actually requires reclaiming space.
    const trigger = state.turnCount === 1 ? Math.min(compactionCfg.targetTokens, DEFAULT_COMPACTION.targetTokens) : compactionCfg.softLimit;
    const pending = attach(view);
    const raw = budget(pending);
    if ((extendedBudget(previous, pending, raw, calibrator?.factor() ?? 1) ?? raw) >= trigger || state.lastInputTokens >= trigger) {
      const projected = projectModelHistory(messages);
      if (projected !== messages) {
        frozen = new WeakMap();
        for (let i = 0; i < messages.length; i++) if (messages[i] !== projected[i]) frozen.set(messages[i]!, projected[i]!);
        projectedOnce = true;
        return attach(projected);
      }
    }
    return pending;
  };

  const summaryUsage: Usage[] = [];
  let incomplete = false;
  const summarize = (messages: Message[]) => {
    incomplete = false;
    if (params.signal.aborted || params.approvals?.current() === false) return null;
    return summarizeTranscript(activeProvider, activeModel, messages, {
      contextWindow: activeWindow,
      maxTokens: Math.min(2048, outputCap(activeProvider, activeModel)),
      signal: params.signal,
      onUsage: usage => summaryUsage.push(usage),
      isCurrent: () => params.approvals?.current() !== false,
      onIncomplete: () => { incomplete = true; },
    });
  };

  // Re-enter the same turn after a failover, including projection, counts and
  // compression. Never carry the primary endpoint's exact count or calibration.
  let switching = false;
  function switchModel(fallback: NonNullable<QueryParams["fallback"]>) {
    state.usingFallback = true;
    switching = true;
    activeProvider = fallback.provider;
    activeModel = fallback.model;
    estimate = estimatorFor(activeProvider.id, activeModel);
    overheadTokens = overhead();
    costs = new WeakMap();
    previous = undefined;
    activeWindow = Math.min(activeWindow, windowFor(activeProvider, activeModel, fallback.contextWindow));
    const next = deriveCompaction(activeWindow);
    compactionCfg = { ...next, softLimit: Math.min(next.softLimit, compactionCfg.softLimit),
      targetTokens: Math.min(next.targetTokens, compactionCfg.targetTokens) };
    state.lastInputTokens = 0;
    state.maxTokensOverride = undefined;
    calibrator = undefined;
    projectedOnce = false;
  }

  nextTurn: while (true) {
    if (params.approvals?.current() === false) {
      yield { type: "notice", level: "warn", text: "权限或临时授权已更新，本次任务停止。请按新设置重新发送。" };
      yield { type: "done", reason: "aborted", turns: state.turnCount };
      return "aborted";
    }
    if (params.signal.aborted) {
      yield { type: "done", reason: "aborted", turns: state.turnCount };
      return "aborted";
    }
    if (!switching) {
      if (state.turnCount >= params.maxTurns) {
        yield { type: "done", reason: "blocking_limit", turns: state.turnCount };
        return "blocking_limit";
      }
      state.turnCount++;
      yield { type: "turn_start", turn: state.turnCount };

      if (state.readOnlyStreak === 3) {
        pushMetaNote(
          state,
          params.onState,
          "You have spent " + state.readOnlyStreak + " consecutive steps only reading or checking. " +
            "Batch independent lookups. If evidence is sufficient, complete the requested work; otherwise target the missing fact. " +
            "Verify with the tools available; do not claim unrun tests passed.",
        );
      }

      // 预算耗尽前给一次收敛提示：合批、别重复验证、完成最小验证后收尾。
      const nudgeAt = Math.max(1, Math.min(15, Math.ceil(params.maxTurns * 0.15)));
      const remainingTurns = params.maxTurns - state.turnCount;
      if (!state.budgetNudgeSent && remainingTurns === nudgeAt) {
        state.budgetNudgeSent = true;
        pushMetaNote(
          state,
          params.onState,
          "Budget notice: " + remainingTurns + " model turns remain. Batch independent reads/searches into one turn, " +
            "do not repeat unchanged checks. Finish the requested work and report what you could actually verify.",
        );
      }
    }
    switching = false;
    state.countedThisTurn = false;

    // ---------- 1. proactive compaction ----------
    // 每轮的固定开销：系统提示 + 工具定义。它们不进 messages，但真的占窗口。
    let requestMessages = prepareMessages(state.messages);

    // 先精简工具结果，仍超限时尝试摘要，只有摘要不可用才裁剪。
    // 压缩目标仅在触发后使用。缺少精确计数时，上一轮真实输入也参与判断。
    // 估算值乘以校准系数：真实/估算的偏差在同一模型同一台机器上通常很稳定。
    const factor = calibrator?.factor() ?? 1;
    const rawEstimate = budget(requestMessages);
    let extended = extendedBudget(previous, requestMessages, rawEstimate, factor);
    let effective = extended ?? Math.round(rawEstimate * factor);
    const actual = state.lastInputTokens;
    let countedExactly = false;
    const initialView = requestMessages;
    const outputFor = (input: number) => outputBudget(activeWindow, input,
      Math.min(state.maxTokensOverride ?? params.maxTokens, outputCap(activeProvider, activeModel)));

    // 接近阈值时问服务商要精确值：这是唯一"真"的数，估算和校准都只是逼近它。
    // 达到软上限的 60% 后，每轮至多请求一次精确计数。
    if (
      params.countTokens !== "off" &&
      !state.countedThisTurn &&
      effective >= compactionCfg.softLimit * 0.6 &&
      typeof activeProvider.countTokens === "function"
    ) {
      state.countedThisTurn = true;
      const exact = await activeProvider
        .countTokens({
          model: activeModel,
          system: params.systemPrompt,
          messages: requestMessages,
          tools: requestTools,
          maxTokens: Math.max(1, outputFor(effective)),
          signal: params.signal,
        })
        .catch(() => null);
      if (typeof exact === "number" && Number.isFinite(exact) && exact > 0) {
        effective = exact;
        countedExactly = true;
        // 精确值同时喂给校准器：以后没联网也能更准。
        calibrator?.record(rawEstimate, exact);
      }
    }
    if (params.signal.aborted || params.approvals?.current() === false) {
      yield { type: "done", reason: "aborted", turns: state.turnCount };
      return "aborted";
    }
    let pressure = effective > compactionCfg.softLimit || (!countedExactly && actual > compactionCfg.softLimit);
    const originals = new Map<Message, Message>();
    if (pressure && !params.signal.aborted) {
      // Count the full request before any irreversible change. When the tools
      // or system prompt tip it over the limit, cheap compression can still help.
      const compacted = compactCheap(state.messages, { ...compactionCfg, softLimit: 0 });
      if (compacted.applied.length) {
        const view = prepareMessages(compacted.messages);
        const reduced = budget(view);
        if (reduced < rawEstimate) {
          pressure = Math.round(reduced * (countedExactly ? effective / rawEstimate : factor)) > compactionCfg.softLimit;
          // If we still need a handoff, render its evidence before replacing
          // the old tool outputs with placeholders. Keep the compacted tail.
          if (pressure) compacted.messages.forEach((m, i) => {
            if (m !== state.messages[i]) originals.set(m, state.messages[i]);
          });
          state.messages = compacted.messages;
          requestMessages = view;
          try { params.onState?.(state.messages); } catch { /* mirror is best effort */ }
          yield { type: "compaction", applied: compacted.applied,
            tokensBefore: compacted.tokensBefore, tokensAfter: compacted.tokensAfter };
        }
      }
    }
    if (pressure && !params.signal.aborted) {
      const historyBeforeSummary = state.messages;
      const beforeSummary = contextTokens(state.messages);
      const pre = await runHooks(
        params.hooks?.PreCompact,
        { event: "PreCompact", sessionId: params.sessionId, cwd: params.toolContext.cwd },
        { cwd: params.toolContext.cwd, logger: params.logger, signal: params.signal },
      );
      if (pre.additionalContext) {
        yield { type: "notice", level: "info", text: "compact hook: " + pre.additionalContext };
      }
      // A fixed message count can fill a small window immediately after every
      // summary. Aim for the same target/trigger ratio within the usable space.
      const available = Math.max(0, compactionCfg.softLimit - overheadTokens);
      const tailBudget = available * Math.min(1, compactionCfg.targetTokens / Math.max(1, compactionCfg.softLimit));
      const split = splitForSummary(state.messages, compactionCfg.keepRecentMessages, tailBudget,
        messages => budget(messages) - overheadTokens);
      // 只摘要"老前缀"；最近几条原样留着，否则用户刚说的话会被摘要复述覆盖。
      // older 为空 = 没有可分的老前缀（消息少但每条很大）：这时**不摘要**，
      // 否则整段历史会被一条有损摘要替换掉，用户刚发的指令直接消失。
      const source = split.older;
      const summary = source.length
        ? await summarize(source.map(m => originals.get(m) ?? m))
        : null;
      originals.clear();
      for (const usage of summaryUsage.splice(0)) yield recordUsage(state, usage);
      if (params.signal.aborted || params.approvals?.current() === false) {
        yield { type: "done", reason: "aborted", turns: state.turnCount };
        return "aborted";
      }
      if (summary && contextTokens([summary]) < contextTokens(source)) {
        state.messages = applySummary(split, summary);
        try {
          params.onState?.(state.messages);
        } catch (err) {
          yield { type: "notice", level: "warn", text: "onState failed: " + (err instanceof Error ? err.message : String(err)) };
        }
        yield {
          type: "compaction",
          applied: ["summarize(" + source.length + " msgs)"],
          tokensBefore: beforeSummary,
          tokensAfter: contextTokens(state.messages),
        };
      } else if (incomplete) {
        // Avoid submitting the entire uncompressed history or paying for the
        // same set of parts again through the overflow retry.
        yield { type: "done", reason: "model_error", turns: state.turnCount, error: "摘要未完成，已保留当前上下文。请稍后重试。" };
        return "model_error";
      } else if (source.length && !summary) {
        // 摘要不可用（没有 provider / 请求失败）时才退回 snip，并且明确告诉用户。
        const fallback = snip(state.messages, compactionCfg.keepRecentMessages);
        if (fallback.dropped > 0) {
          state.messages = fallback.messages;
          try {
            params.onState?.(state.messages);
          } catch (err) {
            yield { type: "notice", level: "warn", text: "onState failed: " + (err instanceof Error ? err.message : String(err)) };
          }
          yield {
            type: "compaction",
            applied: ["snip(" + fallback.dropped + ")"],
            tokensBefore: beforeSummary,
            tokensAfter: contextTokens(state.messages),
          };
        }
        yield { type: "notice", level: "warn", text: fallback.dropped
          ? "context summary failed; fell back to dropping old turns"
          : "context summary failed; retained existing history" };
      }
      if (state.messages !== historyBeforeSummary) requestMessages = prepareMessages(state.messages);
    }

    // ---------- 2. stream the model call ----------
    let assistant: AssistantMessage | null = null;
    let usage: Usage | undefined;
    let transientAttempt = 0;

    while (true) {
      if (params.signal.aborted || params.approvals?.current() === false) {
        yield { type: "done", reason: "aborted", turns: state.turnCount };
        return "aborted";
      }
      try {
        state.lastEstimate = budget(requestMessages);
        const input = (countedExactly || extended !== undefined) && requestMessages === initialView
          ? effective : Math.ceil(state.lastEstimate * Math.max(1, factor));
        const maxTokens = outputFor(input);
        if (maxTokens < 1) throw new PE("prompt_too_long",
          "Input and safety margin exhaust the model window. Shorten the input or check the configured window.");
        const request = {
          model: activeModel,
          system: params.systemPrompt,
          messages: requestMessages,
          tools: requestTools,
          maxTokens,
          temperature: params.temperature,
          signal: params.signal,
        };
        let assembled: AssistantMessage | null = null;
        const streamStart = Date.now();
        let firstTokenAt = 0;
        for await (const ev of activeProvider.stream(request)) {
          if (ev.type === "thinking_delta") {
            // 推理流只透传给 UI；不进 transcript、不算 TTFT（它不是"答案的开始"）
            yield { type: "thinking_delta", text: ev.text };
          } else if (ev.type === "text_delta") {
            if (!firstTokenAt) {
              firstTokenAt = Date.now();
              state.ttftTotal += firstTokenAt - streamStart;
              state.ttftCount++;
            }
            yield { type: "text_delta", text: ev.text };
          } else {
            assembled = ev.message;
            usage = ev.message.usage;
          }
        }
        state.modelMs += Date.now() - streamStart;
        if (!assembled) throw new PE("model_error", "provider returned no message");
        // 0 个内容块的回复不是"答完了"，而是"什么都没答"：
        // 以前它会被当成 end_turn 直接以 completed 结束，用户看到一片空白。
        //
        // 但要先区分一种**不是空响应**的情况：推理模型（deepseek-flash 这类）会先写
        // reasoning_content，输出预算被推理吃光时 content 就是空的、finish_reason=length。
        // 这种情况该走下面的 max_tokens 升级路径，而不是当成"空回复"重试两次后报错。
        const burnedByReasoning =
          assembled.stopReason === "max_tokens" && assembled.content.length === 0;
        if (assembled.content.length === 0 && !burnedByReasoning) {
          if (state.emptyResponses < 2) {
            state.emptyResponses++;
            yield {
              type: "notice",
              level: "warn",
              text:
                "provider returned an empty message; retrying (" +
                state.emptyResponses +
                "/2) —— 若该模型是推理型（deepseek-flash 等），通常是输出预算被推理吃光，请提高 maxTokens",
            };
            continue;
          }
          throw new PE("model_error", "provider returned an empty message twice");
        }
        if (burnedByReasoning) {
          yield {
            type: "notice",
            level: "warn",
            text: "输出预算被推理过程吃光了（推理模型），将按当前可用窗口调整输出额度",
          };
        }
        assistant = assembled;
        break;
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        // fetch 层的网络抖动不是 ProviderError：ECONNRESET / ETIMEDOUT / "fetch failed"
        // 这类错误重试就好，以前它们被归成 model_error 直接终止整轮。
        const networkish = !(err instanceof PE) && /fetch failed|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|terminated/i.test(raw);
        const pe = err instanceof PE ? err : new PE(networkish ? "rate_limit" : "model_error", raw);

        if (pe.kind === "rate_limit" || pe.kind === "overloaded") {
          if (transientAttempt < MAX_TRANSIENT_RETRIES) {
            transientAttempt++;
            // 服务端给了 Retry-After 就听它的（不再抖动：那是明确指令）；
            // 没给才用指数退避 + ±25% 抖动，避免多会话在同一毫秒一起重试。
            const base = 500 * 2 ** transientAttempt;
            const waitMs =
              pe.retryAfterMs !== undefined
                ? pe.retryAfterMs
                : Math.round(base * (0.75 + Math.random() * 0.5));
            yield {
              type: "notice",
              level: "warn",
              text:
                (networkish ? "network error" : "provider " + pe.kind) +
                ", retrying in " + waitMs + "ms" +
                (pe.retryAfterMs !== undefined ? " (server Retry-After)" : "") +
                " (" + transientAttempt + "/" + MAX_TRANSIENT_RETRIES + ")",
            };
            await sleep(waitMs, params.signal);
            continue;
          }
          if (!state.usingFallback && params.fallback) {
            switchModel(params.fallback);
            yield {
              type: "notice",
              level: "warn",
              text: "primary model kept failing (" + pe.kind + "); switching to fallback " + activeModel,
            };
            continue nextTurn;
          }
          yield { type: "done", reason: "model_error", turns: state.turnCount, error: pe.message };
          return "model_error";
        }

        if (pe.kind === "prompt_too_long") {
          previous = undefined;
          extended = undefined;
          // Continue site: reactive compact, exactly once.
          if (!state.hasAttemptedReactiveCompact) {
            const keepRecent = Math.max(4, Math.floor(compactionCfg.keepRecentMessages / 2));
            // Keep the prefix available until a usable summary exists. Snipping
            // first would feed the model just a "[snip]" marker and the tail.
            const history = state.messages;
            const before = contextTokens(requestMessages);
            const split = splitForSummary(state.messages, keepRecent);
            const summary = split.older.length
              ? await summarize(split.older)
              : null;
            for (const usage of summaryUsage.splice(0)) yield recordUsage(state, usage);
            if (params.signal.aborted || params.approvals?.current() === false) {
              yield { type: "done", reason: "aborted", turns: state.turnCount };
              return "aborted";
            }
            if (summary && contextTokens([summary]) < contextTokens(split.older)) {
              state.messages = applySummary(split, summary);
            } else if (incomplete) {
              yield { type: "done", reason: "prompt_too_long", turns: state.turnCount, error: "应急摘要未完成，已保留当前上下文。" };
              return "prompt_too_long";
            } else if (!summary && split.older.length) {
              const fallback = snip(state.messages, keepRecent);
              state.messages = fallback.messages;
              if (fallback.dropped) yield { type: "notice", level: "warn", text: "context summary failed; fell back to dropping old turns" };
            }
            const view = prepareMessages(state.messages);
            const retryView = projectModelHistory(view, { overflow: true });
            // Keep an exact count only for the same request. Rebuilding an
            // unchanged ephemeral suffix must not lose a confirmed overflow.
            if (history !== state.messages || retryView !== view) requestMessages = retryView;
            for (let i = 0; i < view.length; i++) {
              if (retryView[i] !== view[i]) overflowView.set(state.messages[i], retryView[i]);
            }
            state.hasAttemptedReactiveCompact = true;
            try {
              params.onState?.(state.messages);
            } catch (err) {
              // 状态镜像失败不该让整轮对话炸掉
              yield { type: "notice", level: "warn", text: "onState failed: " + (err instanceof Error ? err.message : String(err)) };
            }
            yield {
              type: "compaction",
              applied: ["reactive_compact"],
              viewOnly: state.messages === history,
              tokensBefore: before,
              tokensAfter: contextTokens(requestMessages),
            };
            continue;
          }
          yield { type: "done", reason: "prompt_too_long", turns: state.turnCount, error: pe.message };
          return "prompt_too_long";
        }

        // 认证失败/服务端错误：先看有没有备用模型，没有才报错。
        if (!state.usingFallback && params.fallback) {
          switchModel(params.fallback);
          yield {
            type: "notice",
            level: "warn",
            text: "primary model failed (" + pe.kind + "); switching to fallback " + activeModel,
          };
          continue nextTurn;
        }

        // 认证失败几乎总是配置问题，给一句能直接行动的提示，别只抛 401 原文。
        const hint =
          pe.kind === "auth"
            ? "（检查 API Key、Base URL 与模型名；密钥只存在 ~/.jysharness/secrets.json）"
            : "";
        yield { type: "done", reason: "model_error", turns: state.turnCount, error: pe.message + hint };
        return "model_error";
      }
    }

    state.messages = [...state.messages, assistant];
    try {
      params.onState?.(state.messages);
    } catch (err) {
      // 状态镜像失败不该让整轮对话炸掉
      yield { type: "notice", level: "warn", text: "onState failed: " + (err instanceof Error ? err.message : String(err)) };
    }
    try {
      params.persist?.(assistant);
    } catch (err) {
      // 落盘失败：提示用户，但不要丢掉这一轮已经产出的内容
      yield { type: "notice", level: "warn", text: "persist failed: " + (err instanceof Error ? err.message : String(err)) };
    }
    yield { type: "assistant_message", message: assistant };

    previous = undefined;
    if (usage) {
      // 真实输入 = 未命中 + 缓存读 + 缓存写。
      const actualInput = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheCreationTokens ?? 0);
      state.lastInputTokens = actualInput;
      if (activeProvider.id === "deepseek" && !state.hasAttemptedReactiveCompact &&
          Number.isSafeInteger(actualInput) && actualInput > 0 && (usage.cacheReadTokens ?? 0) >= actualInput / 2) {
        previous = { view: requestMessages, input: actualInput, raw: state.lastEstimate };
      }
      if (state.lastEstimate > 0) calibrator?.record(state.lastEstimate, actualInput);
      yield recordUsage(state, usage);
      yield timingEvent(state);
    }

    // ---------- 3. max_tokens recovery (continue sites) ----------
    if (assistant.stopReason === "max_tokens" && assistant.content.length === 0) {
      // 空内容 + 被截断：没有可展示的回复，只能升级预算重来（不是"答完了"）。
      if (state.maxTokensOverride === undefined) {
        state.maxTokensOverride = Math.max(params.maxTokens, ESCALATED_MAX_TOKENS);
        yield {
          type: "notice",
          level: "info",
          text: "empty reply truncated, retrying within the remaining context window",
        };
        state.messages = [...state.messages];
        continue;
      }
    }
    if (assistant.stopReason === "max_tokens") {
      if (state.maxTokensOverride === undefined) {
        state.maxTokensOverride = Math.max(params.maxTokens, ESCALATED_MAX_TOKENS);
        yield { type: "notice", level: "info", text: "output truncated, retrying within the remaining context window" };
        continue;
      }
      if (state.maxTokensRecovery < MAX_OUTPUT_RECOVERY) {
        state.maxTokensRecovery++;
        state.messages = [
          ...state.messages,
          {
            role: "user",
            isMeta: true,
            content: [
              {
                type: "text",
                text:
                  "Output limit hit. Resume directly from where you stopped - no apology, no recap. " +
                  "Break the remaining work into smaller pieces.",
              },
            ],
          },
        ];
        yield { type: "notice", level: "info", text: "asking the model to resume (attempt " + state.maxTokensRecovery + ")" };
        continue;
      }
      // 升上限 + 3 次续写都不够：明确以"输出被截断"结束。
      // 以前这里会掉进 stop hooks 然后报 completed —— 用户拿到半截答案却显示成功。
      yield {
        type: "notice",
        level: "warn",
        text: "output is still truncated after " + MAX_OUTPUT_RECOVERY + " resume attempts; stopping",
      };
      yield { type: "done", reason: "max_output_tokens", turns: state.turnCount, error: "output truncated" };
      return "max_output_tokens";
    }

    // ---------- 4. tool execution ----------
    const toolUses = assistant.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
    if (toolUses.length === 0) {
      // ---------- 5. stop hooks ----------
      const stopHook = await runHooks(
        params.hooks?.Stop,
        { event: "Stop", sessionId: params.sessionId, cwd: params.toolContext.cwd, toolResult: "" },
        { cwd: params.toolContext.cwd, logger: params.logger, signal: params.signal },
      );
      if (stopHook.decision === "deny") {
        state.stopHookDenials++;
        if (state.stopHookDenials >= MAX_STOP_HOOK_DENIALS) {
          // 钩子永远不满意时，不能一路烧到 maxTurns 才停；
          // 用专门的终止原因告诉调用方"是钩子拦的不是轮次用完了"。
          yield {
            type: "notice",
            level: "warn",
            text: "Stop hook blocked completion " + state.stopHookDenials + " times; giving up",
          };
          yield {
            type: "done",
            reason: "stop_hook_prevented",
            turns: state.turnCount,
            error: stopHook.reason ?? "blocked by Stop hook",
          };
          return "stop_hook_prevented";
        }
        state.messages = [
          ...state.messages,
          { role: "user", isMeta: true, content: [{ type: "text", text: "Hook blocked completion: " + (stopHook.reason ?? "unspecified") }] },
        ];
        continue;
      }
      if (stopHook.additionalContext) {
        state.messages = [
          ...state.messages,
          { role: "user", isMeta: true, content: [{ type: "text", text: stopHook.additionalContext }] },
        ];
        continue;
      }
      yield { type: "done", reason: "completed", turns: state.turnCount };
      return "completed";
    }

    const results: ToolResultBlock[] = [];
    const lookup = {
      get: (n: string) => params.preloadedToolMap.get(n),
      names: () => params.tools.map((t) => t.name),
    };
    const prepared = toolUses.map((tu) =>
      prepareCall(lookup, { id: tu.id, name: tu.name, input: tu.input }),
    );

    // Permissions/hooks run serially (they may prompt the user); execution
    // then partitions into parallel-read and serial-write batches.
    const approved: PreparedCall[] = [];
    for (const call of prepared) {
      const block = await gateCall(call, params);
      if (block) {
        block.content = redactSecrets(block.content);
        results.push(block);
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
      if (batch.concurrencySafe) {
        // 同一批里完全相同的只读调用只执行一次：模型经常一口气读同一份文件两遍，
        // 那是纯重复的 token 和 IO。判重键 = 工具名 + 稳定序列化的入参。
        const keyOf = (c: PreparedCall) => c.request.name + ":" + stableKey(c.request.input);
        const unique: PreparedCall[] = [];
        const seen = new Map<string, PreparedCall>();
        for (const c of batch.calls) {
          const dedupable = c.tool?.isReadOnly === true;
          const key = keyOf(c);
          if (dedupable && seen.has(key)) continue;
          if (dedupable) seen.set(key, c);
          unique.push(c);
        }

        // 并发有上限：只读批量并行是为了延迟，不是为了把句柄打爆。
        const outcomes = await mapWithLimit(
          unique,
          MAX_PARALLEL_TOOLS,
          async (call) => ({ call, outcome: await timedExecute(call, params, state) }),
        );
        const byCall = new Map(outcomes.map((o) => [o.call, o]));

        for (const call of batch.calls) {
          const original = call.tool?.isReadOnly === true ? seen.get(keyOf(call)) ?? call : call;
          const hit = byCall.get(original);
          const outcome = hit?.outcome ?? { result: { content: "internal: missing outcome", isError: true }, durationMs: 0 };
          const isDup = Boolean(hit && hit.call !== call);
          const result = isDup
            ? {
                ...outcome.result,
                metadata: { ...(outcome.result.metadata ?? {}), dedupedFrom: hit!.call.request.id },
              }
            : outcome.result;
          results.push(toResultBlock(call.request.id, call.request.name, result));
          yield {
            type: "tool_end",
            id: call.request.id,
            name: call.request.name,
            result,
            durationMs: isDup ? 0 : outcome.durationMs,
          };
        }
      } else {
        // 不同文件的写操作彼此独立：按目标路径分组并行，同文件仍保序。
        const { calls: group, endIndex } = collectWriteGroup(
          batches,
          batchIndex,
          params.toolContext.cwd,
          MAX_PARALLEL_WRITES,
        );
        batchIndex = endIndex;
        if (group.length === 1) {
          const call = group[0]!;
          yield {
            type: "tool_start",
            id: call.request.id,
            name: call.request.name,
            input: call.request.input,
          };
          const outcome = await timedExecute(call, params, state);
          results.push(toResultBlock(call.request.id, call.request.name, outcome.result));
          yield {
            type: "tool_end",
            id: call.request.id,
            name: call.request.name,
            result: outcome.result,
            durationMs: outcome.durationMs,
          };
        } else {
          for (const call of group) {
            yield {
              type: "tool_start",
              id: call.request.id,
              name: call.request.name,
              input: call.request.input,
            };
          }
          const outcomes = await mapWithLimit(
            group,
            MAX_PARALLEL_WRITES,
            async (call) => ({ call, outcome: await timedExecute(call, params, state) }),
          );
          for (const { call, outcome } of outcomes) {
            results.push(toResultBlock(call.request.id, call.request.name, outcome.result));
            yield {
              type: "tool_end",
              id: call.request.id,
              name: call.request.name,
              result: outcome.result,
              durationMs: outcome.durationMs,
            };
          }
        }
      }
    }

    // 多轮"只看不改"是长任务里最典型的空转。
    const wroteSomething = approved.some((call) => call.tool?.isReadOnly !== true);
    state.readOnlyStreak = wroteSomething ? 0 : state.readOnlyStreak + 1;
    state.steps += results.length;
    state.messages = [...state.messages, toolResultMessage(results)];
    try {
      params.onState?.(state.messages);
    } catch (err) {
      // 状态镜像失败不该让整轮对话炸掉
      yield { type: "notice", level: "warn", text: "onState failed: " + (err instanceof Error ? err.message : String(err)) };
    }
    try {
      params.persist?.(toolResultMessage(results));
    } catch (err) {
      // 落盘失败：提示用户，但不要丢掉这一轮已经产出的内容
      yield { type: "notice", level: "warn", text: "persist failed: " + (err instanceof Error ? err.message : String(err)) };
    }
    yield timingEvent(state);
    // Continue site: normal next turn.
  }
}

function recordUsage(state: LoopState, usage: Usage): HarnessEvent {
  state.totalInput += usage.inputTokens;
  state.totalOutput += usage.outputTokens;
  state.totalCacheRead += usage.cacheReadTokens ?? 0;
  state.totalCacheCreation += usage.cacheCreationTokens ?? 0;
  return {
    type: "usage", usage, totalInput: state.totalInput, totalOutput: state.totalOutput,
    cacheRead: state.totalCacheRead, cacheCreation: state.totalCacheCreation,
  };
}

async function timedExecute(
  call: PreparedCall,
  params: QueryParams,
  state: LoopState,
): Promise<{ result: ToolResult; durationMs: number }> {
  const started = Date.now();
  // 编辑现有文件前，先确认模型已经读取当前版本。
  const blocked = await checkObservation(state, call, params.toolContext.cwd);
  if (blocked) return { result: { content: blocked, isError: true }, durationMs: 0 };
  // 熔断：同一个工具连续失败多次后先歇一会。
  const shorted = params.toolHealth?.check(call.request.name);
  if (shorted) {
    return {
      result: { content: "<tool_use_error>" + shorted + "</tool_use_error>", isError: true },
      durationMs: 0,
    };
  }

  if (params.signal.aborted || params.approvals?.current() === false || (call.checkApproval && !call.checkApproval())) {
    const reason = "permission_changed";
    params.approvals?.record({ tool: call.request.name, origin: params.toolContext.depth ? "subagent" : "main", behavior: "deny", reason });
    return { result: { content: "操作已取消或权限、目标发生变化，请重新发起请求。", isError: true }, durationMs: 0 };
  }
  const result = await executeCall(call, {
    resultBudget: PRUNE_BUDGET,
    ...params.toolContext, signal: params.signal, readRules: params.permission.rules, checkApproval: call.checkApproval,
  });
  // A capacity refusal did not execute the tool. Don't trip its circuit breaker.
  if (!result.metadata?.resourceBlocked) params.toolHealth?.record(call.request.name, Boolean(result.isError));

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

  const feedback = toolFeedback(state, call, content, Boolean(result.isError));
  if (feedback) content += feedback;
  if (!result.isError) {
    await recordObservation(state, call, params.toolContext.cwd);
    if (call.request.name === "Grep" && params.preloadedToolMap.get("Grep") === call.tool) {
      const observations = result.metadata?.observations as { path: string; mtimeMs: number; size: number }[] | undefined;
      for (const observation of observations ?? []) state.readFiles.set(observation.path, observation);
    }
  }
  const durationMs = Date.now() - started; state.toolMs += durationMs; // 统一出口累加工具用时
  // Hooks can add diagnostics after the registry has sanitised the tool body.
  return { result: { ...result, content: pruneResult(redactSecrets(content)) }, durationMs };
}

/** Attach runtime data once to the initiating request, keeping the prefix stable within a turn. */
export function withEphemeral(messages: Message[], suffix?: string, anchor?: Message, attached?: WeakMap<Message, Message>): Message[] {
  if (!suffix || messages.length === 0) return messages;
  const anchoredIndex = anchor?.role === "user" ? messages.indexOf(anchor) : -1;
  const index = anchoredIndex >= 0 ? anchoredIndex : messages.length - 1;
  const message = messages[index]!;
  if (message.role !== "user") return messages;
  const next = messages.slice();
  next[index] = attached?.get(message) ?? { ...message, content: [...message.content, { type: "text", text: suffix }] };
  attached?.set(message, next[index]);
  return next;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

export type { ProviderError };
