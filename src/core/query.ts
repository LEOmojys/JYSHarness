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
import { pushMetaNote, syncHistory, timingEvent } from "./toolSchedule.ts";
import { backgroundUpdates, executeToolBatch, type ToolExecutionState } from "./toolExecution.ts";
import { ToolOperations } from "./toolOperations.ts";
import { mcpCatalog } from "../mcp/catalog.ts";
import { TaskBudgetExceeded, type TaskBudget } from "./taskBudget.ts";
import type { TaskBoard, WatchedFiles } from "./taskBoard.ts";
import type { InferredInputs } from "./inferredInputs.ts";
import type { AssistantMessage, Message, ToolUseBlock, Usage } from "./types.ts";
import { getText, toolResultMessage } from "./types.ts";
import type { TaskApprovals } from "../permissions/approvals.ts";
import { estimatorFor, estimateMessagesTokens, estimateToolTokens, extendedBudget, type MeasuredPrefix, type TokenCalibrator } from "../util/tokens.ts";
import { outputBudget, outputCap, windowFor } from "../context/limits.ts";
import { projectModelHistory } from "../context/modelHistory.ts";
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
import type { Tool, ToolContext } from "../tools/types.ts";
import type { DecisionContext, PermissionDecision } from "../permissions/engine.ts";
import { runHooks, type HookDefinition, type HookEvent } from "../hooks/hooks.ts";
import type { Logger } from "../util/log.ts";

import type { ApprovalOutcome, HarnessEvent, TerminalReason } from "./events.ts";
export type { ApprovalOutcome, HarnessEvent, TerminalReason } from "./events.ts";

export interface QueryParams {
  provider: ModelProvider;
  model: string;
  systemPrompt: string;
  messages: Message[];
  tools: Tool[];
  preloadedToolMap: Map<string, Tool>;
  onVisibleTools?: (tools: Tool[]) => void;
  permission: DecisionContext;
  approvals?: TaskApprovals;
  toolContext: ToolContext;
  hooks?: Partial<Record<HookEvent, HookDefinition[]>>;
  logger: Logger;
  sessionId: string;
  /** Child queries share their parent session's turn in the tool queue. */
  toolOwner?: string;
  operations?: ToolOperations;
  taskBudget?: TaskBudget;
  budgetSlot?: string;
  progress?: import("./agentProgress.ts").AgentProgress;
  handoff?: import("./taskHandoff.ts").TaskHandoff;
  taskBoard?: TaskBoard;
  watched?: WatchedFiles;
  inferred?: InferredInputs;
  prerequisitesCurrent?: () => boolean;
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
  selectedSkills?: string[];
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

interface LoopState extends ToolExecutionState {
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
  ttftTotal: number;
  ttftCount: number;
  steps: number;
  /** 连续多少个只读步骤没有产生任何写入。 */
  readOnlyStreak: number;
  budgetNudgeSent: boolean;
}

const MAX_OUTPUT_RECOVERY = 3;
const MAX_STOP_HOOK_DENIALS = 3;
const ESCALATED_MAX_TOKENS = 32_000;
const MAX_TRANSIENT_RETRIES = 3;

export async function* queryLoop(params: QueryParams): AsyncGenerator<HarnessEvent, TerminalReason> {
  if (!params.operations) params = { ...params, operations: new ToolOperations() };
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

  const catalog = mcpCatalog(params.tools.filter(t => params.preloadedToolMap.has(t.name)), activeWindow);
  function expose(tools: Tool[]) {
    params = { ...params, tools, preloadedToolMap: new Map(tools.map(t => [t.name, t])) };
    params.onVisibleTools?.(tools);
  }
  if (catalog) expose(catalog());
  const definitions = () => params.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  let requestTools = definitions();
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
    // The restored-history cap counts messages. Window pressure always counts
    // the full request, including the system prompt and tool schemas.
    const trigger = state.turnCount === 1
      ? Math.min(compactionCfg.targetTokens, overheadTokens + DEFAULT_COMPACTION.targetTokens)
      : compactionCfg.softLimit;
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
  const ledger = params.taskBudget;
  const child = params.toolContext.depth > 0 ? params.budgetSlot ?? true : false;
  const reviews = params.taskBoard?.reviews;
  const required = () => reviews?.required(params.toolContext.workspaceRoot);
  const successfulTools = params.selectedSkills?.length && params.hooks?.Stop?.length ? new Set<string>() : undefined;
  const checkStop = () => runHooks(
    params.hooks?.Stop,
    { event: "Stop", sessionId: params.sessionId, cwd: params.toolContext.cwd, toolResult: "",
      ...(successfulTools ? { selectedSkills: params.selectedSkills, successfulTools: [...successfulTools] } : {}) },
    { cwd: params.toolContext.cwd, logger: params.logger, signal: params.signal },
  );
  let budgetWarning = false;
  let summaryBlocked: TaskBudgetExceeded | undefined;
  let incomplete = false;
  const summarize = (messages: Message[]) => {
    incomplete = false;
    if (params.signal.aborted || params.approvals?.current() === false) return null;
    const metered = ledger?.summaryProvider(activeProvider, estimate, child, err => { summaryBlocked = err; }) ?? activeProvider;
    return summarizeTranscript(metered, activeModel, messages, {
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
    if (params.prerequisitesCurrent?.() === false) {
      yield { type: "done", reason: "aborted", turns: state.turnCount, error: "Prerequisite changed." };
      return "aborted";
    }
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
        const risk = required();
        if (risk) {
          yield { type: "done", reason: "review_required", turns: state.turnCount, error: risk };
          return "review_required";
        }
        yield { type: "done", reason: "blocking_limit", turns: state.turnCount };
        return "blocking_limit";
      }
      state.turnCount++;
      yield { type: "turn_start", turn: state.turnCount };
      const changes = params.watched?.notice() || params.taskBoard?.warnings();
      if (changes) pushMetaNote(state, params.onState, changes);
      const advisory = params.inferred?.notice() || params.taskBoard?.reviews.notice(params.toolContext.workspaceRoot);
      if (advisory) pushMetaNote(state, params.onState, advisory);
      const risk = reviews?.gate.prompt(required() ?? "");
      if (risk) pushMetaNote(state, params.onState, risk);
      if (ledger && (child || ledger.strict) && !budgetWarning && ledger.available(child) <= ledger.limit * 0.2) {
        budgetWarning = true;
        pushMetaNote(state, params.onState, "Shared token budget low. Finish with available evidence. Do not delegate further.");
      }

      const update = backgroundUpdates(params);
      if (update) pushMetaNote(state, params.onState, update);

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
      for (const usage of summaryUsage.splice(0)) yield recordUsage(state, usage, "summary");
      if (summaryBlocked) {
        yield { type: "done", reason: "blocking_limit", turns: state.turnCount, error: summaryBlocked.message };
        return "blocking_limit";
      }
      if (params.signal.aborted || params.approvals?.current() === false) {
        yield { type: "done", reason: "aborted", turns: state.turnCount };
        return "aborted";
      }
      if (summary && contextTokens([summary]) < contextTokens(source)) {
        state.messages = applySummary(split, summary);
        yield* syncHistory(state.messages, params);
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
        let fallback = snip(state.messages, compactionCfg.keepRecentMessages);
        // A fixed number of tool pairs can exceed a small window once tool
        // schemas are counted. Only shorten the tail if the request cannot fit.
        if (!outputFor(budget(prepareMessages(fallback.messages)) * Math.max(1, factor))) {
          fallback = snip(state.messages, compactionCfg.keepRecentMessages, tailBudget);
        }
        if (fallback.dropped > 0) {
          state.messages = fallback.messages;
          yield* syncHistory(state.messages, params);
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
        const holdText = reviews?.gate.active;
        const streamStart = Date.now();
        let firstTokenAt = 0;
        const stream = ledger ? ledger.stream(activeProvider, request, input, child) : activeProvider.stream(request);
        for await (const ev of stream) {
          if (ev.type === "thinking_delta") {
            // 推理流只透传给 UI；不进 transcript、不算 TTFT（它不是"答案的开始"）
            yield { type: "thinking_delta", text: ev.text };
          } else if (ev.type === "text_delta") {
            if (!firstTokenAt) {
              firstTokenAt = Date.now();
              state.ttftTotal += firstTokenAt - streamStart;
              state.ttftCount++;
            }
            if (!holdText) yield { type: "text_delta", text: ev.text };
          } else {
            assembled = ev.message;
            usage = ev.message.usage;
          }
        }
        state.modelMs += Date.now() - streamStart;
        if (!assembled) throw new PE("model_error", "provider returned no message");
        // 推理耗尽输出预算时走 max_tokens 升级路径。其余空响应先计费再重试。
        const burnedByReasoning =
          assembled.stopReason === "max_tokens" && assembled.content.length === 0;
        if (assembled.content.length === 0 && !burnedByReasoning) {
          if (usage) yield recordUsage(state, usage, "discarded");
          yield timingEvent(state);
          if (state.emptyResponses < 2) {
            state.emptyResponses++;
            yield {
              type: "notice",
              level: "warn",
              text: "provider returned an empty message; retrying (" + state.emptyResponses + "/2)",
            };
            continue;
          }
          throw new PE("model_error", "provider returned an empty message after two retries");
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
        if (err instanceof TaskBudgetExceeded) {
          yield { type: "notice", level: "warn", text: err.message };
          yield { type: "done", reason: "blocking_limit", turns: state.turnCount, error: err.message };
          return "blocking_limit";
        }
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
            for (const usage of summaryUsage.splice(0)) yield recordUsage(state, usage, "summary");
            if (summaryBlocked) {
              yield { type: "done", reason: "blocking_limit", turns: state.turnCount, error: summaryBlocked.message };
              return "blocking_limit";
            }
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
            yield* syncHistory(state.messages, params);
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

    const toolUses = assistant.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
    if (toolUses.some(call => typeof call.id !== "string" || !call.id.trim()) ||
        new Set(toolUses.map(call => call.id)).size !== toolUses.length) {
      if (usage) yield recordUsage(state, usage, "discarded");
      yield timingEvent(state);
      yield { type: "done", reason: "model_error", turns: state.turnCount,
        error: "Invalid or duplicate tool call IDs in one response. No tools were executed for this response." };
      return "model_error";
    }
    // A Stop hook can change a tracked input. Wait for it before publishing
    // or persisting the model's final answer, and never run it twice.
    const checkedStop = reviews?.gate.active && !toolUses.length && assistant.stopReason !== "max_tokens"
      ? await checkStop() : undefined;
    if (checkedStop && required()) {
      assistant = { ...assistant, content: [{ type: "text", text: "依赖发生变化，当前结果尚未通过复核。" }] };
    }
    if (reviews?.gate.active && getText(assistant.content)) yield { type: "text_delta", text: getText(assistant.content) };
    state.messages = [...state.messages, assistant];
    yield* syncHistory(state.messages, params, true);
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
    if (toolUses.length === 0) {
      // ---------- 5. stop hooks ----------
      const stopHook = checkedStop ?? await checkStop();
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
      // A dependency may have changed while the model was streaming its final answer.
      const changes = params.watched?.notice() || params.taskBoard?.warnings();
      if (changes) {
        pushMetaNote(state, params.onState, changes);
        continue;
      }
      // A weak observation alone never forces another billable request.
      const late = params.taskBoard?.reviews.notice(params.toolContext.workspaceRoot);
      if (late) yield { type: "notice", level: "warn", text: late };
      const risk = required();
      if (risk) {
        if (state.turnCount < params.maxTurns && reviews?.gate.retry()) {
          yield { type: "notice", level: "warn", text: "缺少依赖复核证据，将再尝试一次。" };
          continue;
        }
        yield { type: "done", reason: "review_required", turns: state.turnCount, error: risk };
        return "review_required";
      }
      yield { type: "done", reason: "completed", turns: state.turnCount };
      return "completed";
    }

    const { results, wroteSomething } = yield* executeToolBatch(toolUses, params, state, requestMessages);
    if (successfulTools) results.forEach((result, i) => {
      if (!result.is_error) successfulTools.add(toolUses[i].name);
    });
    if (catalog && toolUses.some(t => t.name === "ToolSearch")) {
      // All calls in this batch saw the same frozen set. Change both the
      // provider definitions and the execution lookup only between rounds.
      const next = catalog();
      if (next.length !== params.tools.length || next.some((t, i) => t !== params.tools[i])) {
        expose(next);
        requestTools = definitions();
        overheadTokens = overhead();
        previous = undefined;
        state.lastInputTokens = 0;
      }
    }
    state.readOnlyStreak = wroteSomething ? 0 : state.readOnlyStreak + 1;
    state.steps += results.length;
    state.messages = [...state.messages, toolResultMessage(results)];
    yield* syncHistory(state.messages, params, true);
    yield timingEvent(state);
    const progress = params.progress?.finishRound(Boolean(child));
    if (progress?.stop && !params.signal.aborted && params.approvals?.current() !== false) {
      yield { type: "done", reason: "stalled", turns: state.turnCount, error: progress.note };
      return "stalled";
    }
    if (progress) pushMetaNote(state, params.onState, progress.note);
    // Continue site: normal next turn.
  }
}

function recordUsage(state: LoopState, usage: Usage, source?: "summary" | "discarded"): HarnessEvent {
  state.totalInput += usage.inputTokens;
  state.totalOutput += usage.outputTokens;
  state.totalCacheRead += usage.cacheReadTokens ?? 0;
  state.totalCacheCreation += usage.cacheCreationTokens ?? 0;
  return {
    type: "usage", usage, ...(source ? { source } : {}), totalInput: state.totalInput, totalOutput: state.totalOutput,
    cacheRead: state.totalCacheRead, cacheCreation: state.totalCacheCreation,
  };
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
