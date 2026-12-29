/**
 * Context compaction (ch.3.3 / ch.8.4). Progressive: cheapest release first,
 * Keep the original prefix available until summarisation has finished.
 *
 *   L1 microcompact  stub old tool output (and oversized tool input)
 *   L2 summarise     LLM-compress the *old prefix* into a handoff note
 *   L3 snip          fallback when a handoff is unavailable
 *
 * 三条用测试换来的规则，写在这里免得下次又踩：
 *   1. 摘要只压缩"老前缀"，最近几条原样留在后面。整段替换成一条摘要，等于把
 *      用户刚说的话也压掉了 —— 模型看不到原始指令，只能靠摘要复述。
 *   2. 大窗口按消息分段，保留中部诊断与原始标识，所有分段完成后再替换历史。
 *   3. tool_use / tool_result 必须成对。任何裁剪之后都要过 repairToolPairs，
 *      否则一个孤立的 tool_result 就是 400。
 */
import type { Message, TextBlock, ToolResultBlock, Usage } from "../core/types.ts";
import { diagnostics, lookupHint } from "../util/excerpts.ts";
import { redactSecrets } from "../util/redact.ts";
import { foldProse, groupMaterial, missingEvidence } from "./summaryMaterial.ts";
import { getText } from "../core/types.ts";
import { estimatorFor, estimateMessagesTokens, estimateTokens } from "../util/tokens.ts";
import type { ModelProvider, StreamEvent } from "../providers/types.ts";

export interface CompactionConfig {
  /** Compact once the estimate exceeds this. */
  softLimit: number;
  /** Below this we stop compacting. */
  targetTokens: number;
  /** Preferred tail size. Automatic summaries also account for the size of each message. */
  keepRecentMessages: number;
  /** Tool results older than this many messages may be stubbed. */
  microcompactAge: number;
}

export const DEFAULT_COMPACTION: CompactionConfig = {
  softLimit: 60_000,
  targetTokens: 30_000,
  keepRecentMessages: 12,
  microcompactAge: 8,
};

/** Small windows need a larger share for tool overhead and the next reply. */
export function deriveCompaction(contextWindow: number): CompactionConfig {
  const w = Math.max(2_000, Math.floor(contextWindow));
  return {
    softLimit: Math.floor(w * (w < 16_000 ? 0.75 : 0.9)),
    targetTokens: Math.floor(w * 0.4),
    keepRecentMessages: w < 16_000 ? 6 : 12,
    microcompactAge: w < 16_000 ? 4 : 8,
  };
}

export interface CompactionOutcome {
  messages: Message[];
  applied: string[];
  tokensBefore: number;
  tokensAfter: number;
}

export function contextTokens(messages: Message[]): number {
  return estimateMessagesTokens(messages as never);
}

function isToolResultOnly(m: Message): boolean {
  return m.content.length > 0 && m.content.every((b) => b.type === "tool_result");
}

export interface PairRepair {
  messages: Message[];
  droppedResults: number;
  stubbedUses: number;
  droppedMessages: number;
}

/**
 * 唯一的"配对守门人"。
 *
 * 两个方向都会错：
 *   - 留下了 tool_result，但它的 tool_use 被裁掉了  -> API 报 unexpected tool_use_id
 *   - 留下了 tool_use，但结果没留下（中断 / 被裁）  -> API 报 tool_use without tool_result
 * 所以两头都得修：孤儿结果直接删，没结果的调用降级成一段文字。
 */
export function repairToolPairs(messages: Message[]): PairRepair {
  const useIds = new Set<string>();
  const answered = new Set<string>();
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === "tool_use") useIds.add(b.id);
      else if (b.type === "tool_result") answered.add(b.tool_use_id);
    }
  }

  let droppedResults = 0;
  let stubbedUses = 0;
  let droppedMessages = 0;
  const out: Message[] = [];
  for (const m of messages) {
    let changed = false;
    const content = m.content
      .filter((b) => {
        if (b.type !== "tool_result") return true;
        if (useIds.has(b.tool_use_id)) return true;
        droppedResults++;
        changed = true;
        return false;
      })
      .map((b) => {
        if (b.type !== "tool_use") return b;
        if (answered.has(b.id)) return b;
        stubbedUses++;
        changed = true;
        const stub: TextBlock = {
          type: "text",
          text: "[tool call " + b.name + " has no result in this conversation: it was interrupted or dropped by compaction]",
        };
        return stub;
      });
    if (content.length === 0) {
      droppedMessages++;
      continue;
    }
    // 未改动的消息保持原对象：调用方（测试、UI diff）依赖这个身份。
    out.push(changed ? { ...m, content } : m);
  }
  return { messages: out, droppedResults, stubbedUses, droppedMessages };
}

export interface MicrocompactOptions {
  /** Tool result text longer than this becomes a stub. */
  maxResultChars?: number;
  /** Tool *input* JSON longer than this becomes a stub (old Write calls carry whole files). */
  maxInputChars?: number;
}

export interface MicrocompactResult {
  messages: Message[];
  stubbed: number;
  stubbedInputs: number;
}

/** L1: stub out tool results (and huge tool inputs) older than the recent window. */
export function microcompact(
  messages: Message[],
  age = DEFAULT_COMPACTION.microcompactAge,
  opts: MicrocompactOptions = {},
): MicrocompactResult {
  const maxResult = opts.maxResultChars ?? 600;
  const maxInput = opts.maxInputChars ?? 4_000;
  const cutoff = Math.max(0, messages.length - age);
  let stubbed = 0;
  let stubbedInputs = 0;
  const next = messages.map((m, i) => {
    if (i >= cutoff) return m;
    let changed = false;
    const content = m.content.map((b) => {
      if (b.type === "tool_result" && b.content.length > maxResult) {
        const ref = lookupHint(b.content);
        changed = true;
        stubbed++;
        const stub: ToolResultBlock = {
          type: "tool_result",
          tool_use_id: b.tool_use_id,
          content: "[earlier tool output elided by compaction: " + b.content.length + " chars]\n" +
            diagnostics(redactSecrets(b.content), 220) + ref,
          is_error: b.is_error,
        };
        return stub;
      }
      if (b.type === "tool_result" && b.images?.length) {
        changed = true;
        stubbed++;
        const { images, ...text } = b;
        return { ...text, content: b.content + "\n[" + images.length + " earlier images removed by compaction]" };
      }
      if (b.type === "tool_use") {
        const size = JSON.stringify(b.input ?? {}).length;
        if (size > maxInput) {
          changed = true;
          stubbedInputs++;
          return { ...b, input: { _elided: "tool input elided by compaction (" + size + " chars)" } };
        }
      }
      return b;
    });
    if (!changed) return m;
    return { ...m, content };
  });
  return { messages: next, stubbed, stubbedInputs };
}

/** Fallback: use the same pinned messages and tool boundaries as the summary. */
export function snip(messages: Message[], keepRecent: number, tailBudget = Infinity): { messages: Message[]; dropped: number } {
  if (!Number.isFinite(tailBudget) && messages.length <= keepRecent + 2) return { messages, dropped: 0 };
  const split = splitForSummary(messages, keepRecent, tailBudget);
  const dropped = split.older.length;
  if (!dropped) return { messages, dropped: 0 };
  const supplement = missingEvidence(split.older, "", Math.min(512, Math.floor(contextTokens(split.older) / 10)));
  const marker: Message = {
    role: "user",
    isMeta: true,
    content: [{ type: "text", text: "[snip] " + dropped + " earlier messages were dropped to save context." + supplement }],
  };
  const kept = applySummary(split, marker);
  return contextTokens(kept) < contextTokens(messages) ? { messages: kept, dropped } : { messages, dropped: 0 };
}

/**
 * L1 only: no model calls, no information loss beyond tool noise.
 *
 * 这是"先免费减重"的一步，必须和 snip 分开。之前把它们串在一条链上，
 * 结果是：大上下文先被 snip 砍到 target 以下，于是 needsSummary() 永远是 false，
 * 摘要这一步根本不会执行 —— 对话中段被静默丢掉，只留一行"[snip] N messages dropped"。
 * 记一笔：**snip 是摘要的兜底，不是摘要的前置**。
 */
export function compactCheap(
  messages: Message[],
  config: CompactionConfig = DEFAULT_COMPACTION,
): CompactionOutcome {
  const tokensBefore = contextTokens(messages);
  const applied: string[] = [];
  if (tokensBefore <= config.softLimit) {
    return { messages, applied, tokensBefore, tokensAfter: tokensBefore };
  }
  const micro = microcompact(messages, config.microcompactAge);
  if (micro.stubbed > 0 || micro.stubbedInputs > 0) {
    applied.push("microcompact(" + micro.stubbed + " results, " + micro.stubbedInputs + " inputs)");
  }
  return { messages: micro.messages, applied, tokensBefore, tokensAfter: contextTokens(micro.messages) };
}

/** Heuristic-only full pass (micro + snip). The fallback when summarising is unavailable. */
export function compactLocally(
  messages: Message[],
  config: CompactionConfig = DEFAULT_COMPACTION,
): CompactionOutcome {
  const cheap = compactCheap(messages, config);
  const applied = [...cheap.applied];
  let current = cheap.messages;

  if (cheap.tokensBefore <= config.softLimit || cheap.tokensAfter <= config.targetTokens) {
    return cheap;
  }

  const snipped = snip(current, config.keepRecentMessages);
  if (snipped.dropped > 0) {
    current = snipped.messages;
    applied.push("snip(" + snipped.dropped + ")");
  }

  return { messages: current, applied, tokensBefore: cheap.tokensBefore, tokensAfter: contextTokens(current) };
}

/** True when even the cheap passes leave us above target. */
export function needsSummary(messages: Message[], config: CompactionConfig = DEFAULT_COMPACTION): boolean {
  return contextTokens(messages) > config.targetTokens;
}

export interface SummarySplit {
  /** 永远保留的第一条用户消息（原始任务锚点），不参与摘要。 */
  anchor: Message | null;
  /** 要被摘要掉的老前缀。 */
  older: Message[];
  /** 原样保留的最近若干条。 */
  tail: Message[];
}

/**
 * 决定"摘要哪一段、保留哪一段"。
 * tail 必须从一条安全边界开始：不能停在孤立的 tool_result 上。
 *
 * 并且**至少要留 1 条 tail**：当消息条数少但每条很大时（一次大文件 Read 就够），
 * 旧实现会返回 older=[]，调用方随即把整段历史（含用户刚发的指令）替换成一条摘要。
 */
export function splitForSummary(messages: Message[], keepRecent: number, tailBudget = Infinity, measure = contextTokens): SummarySplit {
  const first = messages[0];
  const keepHead = !!first && first.role === "user" && !isToolResultOnly(first);
  const floor = keepHead ? 1 : 0;
  // 能给 tail 的条数：至少 1，至多 keepRecent，且必须给 older 留出位置。
  const tailTarget = Math.min(Math.max(1, keepRecent), messages.length - floor - 1);
  if (tailTarget < 1) return { anchor: null, older: [], tail: messages };
  let start = Math.max(floor, messages.length - tailTarget);
  // Leave headroom for the note and subsequent tool calls. Never sacrifice the
  // newest exchange to hit the target, even when one result alone is too large.
  if (Number.isFinite(tailBudget)) {
    let remaining = tailBudget;
    for (let i = messages.length - 1; i >= start; i--) {
      remaining -= measure([messages[i]]);
      if (remaining < 0 && i < messages.length - 2) {
        start = i + 1;
        break;
      }
    }
  }
  // If a result straddles the boundary, preserve the whole batch, including its call.
  while (start > floor && messages[start].content.some(b => b.type === "tool_result")) start--;
  if (start <= floor || start >= messages.length) return { anchor: null, older: [], tail: messages };
  const older = messages.slice(floor, start);
  const tail = messages.slice(start);
  // A task can span dozens of tool rounds. A tool result or budget note also has
  // role=user, but neither should displace the user's actual instruction/images.
  const latest = messages.findLastIndex(m => m.role === "user" && !m.isMeta &&
    m.content.some(b => b.type === "text" || b.type === "image") &&
    !m.content.some(b => b.type === "tool_result"));
  if (latest >= floor && latest < start) {
    tail.unshift(...older.splice(latest - floor, 1));
  }
  // Don't pay to summarise the previous handoff alone on every subsequent step.
  if (!older.length || (older.length === 1 && older[0].isMeta &&
    /^\[(context compacted|snip)\]/.test(getText(older[0].content)))) {
    return { anchor: null, older: [], tail: messages };
  }
  return {
    anchor: keepHead ? first : null,
    older, tail,
  };
}

export interface SummaryOptions {
  contextWindow?: number;
  /** Explicit single-request override, still bounded by the token window. */
  maxChars?: number;
  /** Extra instruction from /compact <focus>. */
  focus?: string;
  signal?: AbortSignal;
  maxTokens?: number;
  onUsage?: (usage: Usage) => void;
  onBudgetExceeded?: () => void;
  isCurrent?: () => boolean;
  onIncomplete?: () => void;
}

export const SUMMARY_SYSTEM =
  "You compress agent transcripts into dense engineering handoff notes. Nothing else.";

/** Render one message as plain text for the summariser. */
export function renderMessage(m: Message, perBlock = 800): string {
  const body = m.content
    .map((b) => {
      if (b.type === "text") return redactSecrets(b.text);
      if (b.type === "tool_use") return "[tool_use " + b.name + " " + fitTranscript(redactSecrets(JSON.stringify(b.input)), 500) + "]";
      if (b.type === "image") return "[image " + b.mediaType + "]";
      // 推理段落不进摘要：它是模型的草稿，不是结论
      if (b.type === "thinking") return "";
      // Preserve diagnostics in the middle as well as the command and final status.
      return "[tool_result] " + fitTranscript(redactSecrets(b.content), perBlock);
    })
    .join("\n");
  return (m.isMeta ? "SYSTEM_NOTE" : m.role.toUpperCase()) + ": " + body;
}

/**
 * 截断也要保住"最新"。
 * 按长度保留开头和结尾，从中间优先补回诊断和标识。
 */
export function fitTranscript(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars < 80) return text.slice(-maxChars);
  const headChars = Math.floor((maxChars - 64) * 0.25);
  const reserve = Math.min(600, Math.floor(maxChars * 0.4));
  const middle = diagnostics(text.slice(headChars, text.length - (maxChars - headChars - 64 - reserve)), reserve);
  const tailChars = Math.max(0, maxChars - headChars - 64 - middle.length);
  const omitted = Math.max(0, text.length - headChars - tailChars);
  return (
    text.slice(0, headChars) +
    "\n\n[... " + omitted + " chars omitted by compaction ...]\n\n" +
    middle + text.slice(text.length - tailChars)
  );
}

function summaryHeader(focus?: string): string {
  const lines = [
    "Compress the conversation below into a handoff note for your future self.",
    "Your future self sees ONLY this note plus the last few messages verbatim, so",
    "anything you omit is gone. Prefer exact identifiers over prose.",
    "",
    "Use these headings, in this order:",
    "## Goal and constraints",
    "## Decisions made (and why)",
    "## Files touched (path, what changed, current state)",
    "## Errors hit and how they were fixed",
    "## Remaining work (ordered)",
    "## Exact values the next step needs (paths, commands, ids, versions)",
    "",
    "Rules: no pleasantries, no dead ends, keep code identifiers verbatim, max 800 words.",
    "Output only the note.",
  ];
  if (focus?.trim()) {
    lines.push("", "Extra focus requested by the user: " + focus.trim());
  }
  return lines.join("\n") + "\n\n<transcript>\n";
}

function renderHistory(messages: Message[], limit: number): string[] {
  const blocks = messages.map(m => renderMessage(m));
  if (blocks.reduce((sum, block) => sum + block.length + 2, 0) <= limit) return blocks;
  return blocks.map((block, i) => {
    const message = messages[i]!;
    if (message.isMeta || message.content.length !== 1 || message.content[0].type !== "text") return block;
    const prefix = message.role.toUpperCase() + ": ";
    return prefix + foldProse(block.slice(prefix.length));
  });
}

/** Spread a constrained preview across the history. Short messages release
 * their unused share to larger ones; retain a sample from each large middle. */
function preview(blocks: string[], limit: number): string {
  const sizes = blocks.map(b => b.length).sort((a,b) => a - b);
  let remaining = limit - 2 * (blocks.length - 1);
  let cap = 0;
  for (let i = 0; i < sizes.length; i++) {
    cap = Math.floor(remaining / (sizes.length - i));
    if (sizes[i] > cap) break;
    remaining -= sizes[i];
  }
  if (cap < 180) return fitTranscript(blocks.join("\n\n"), limit);
  return blocks.map(block => {
    if (block.length <= cap) return block;
    const width = Math.floor((cap - 80) / 3);
    const middle = Math.floor((block.length - width) / 2);
    const missing = block.length - width * 3;
    return block.slice(0, width) + " [... " + missing + " chars omitted by compaction ...] " +
      block.slice(middle, middle + width) + " [...] " + block.slice(-width);
  }).join("\n\n");
}

function fitPrompt(blocks: string[], opts: SummaryOptions, maxChars: number, estimate = estimateTokens): string {
  const window = opts.contextWindow ?? 200_000;
  const inputBudget = window - summaryOutputLimit(opts) - estimate(SUMMARY_SYSTEM) - 128;
  const header = summaryHeader(opts.focus);
  const suffix = "\n</transcript>";
  if (opts.focus && estimate(header + suffix) + 128 > inputBudget) return "";
  const transcript = blocks.join("\n\n");
  while (maxChars > 0) {
    const text = header + (transcript.length <= maxChars ? transcript : preview(blocks, maxChars)) + suffix;
    const cost = estimate(text) + 4;
    if (cost <= inputBudget) return text;
    maxChars = Math.floor(Math.min(maxChars, transcript.length) * Math.min(0.85, inputBudget / cost));
  }
  return "";
}

export function buildSummaryPrompt(messages: Message[], opts: SummaryOptions = {}): string {
  const limit = opts.maxChars ?? summaryBudgetChars(opts.contextWindow ?? 200_000);
  return fitPrompt(renderHistory(messages, limit), opts, limit);
}

function summaryOutputLimit(opts: SummaryOptions): number {
  return Math.min(opts.maxTokens ?? 2048, Math.floor((opts.contextWindow ?? 200_000) / 4));
}

async function summarizePart(provider: ModelProvider, model: string, prompt: string, opts: SummaryOptions): Promise<string | null> {
  const request = {
    model,
    system: SUMMARY_SYSTEM,
    messages: [{ role: "user" as const, content: [{ type: "text" as const, text: prompt }] }],
    tools: [],
    maxTokens: summaryOutputLimit(opts),
    requireComplete: true,
    disableThinking: true,
    signal: opts.signal,
  };
  let summary = "";
  let completed = false;
  try {
    for await (const ev of provider.stream(request) as AsyncGenerator<StreamEvent>) {
      if (ev.type === "text_delta") summary += ev.text;
      if (ev.type === "done") {
        if (ev.message.usage) opts.onUsage?.(ev.message.usage);
        completed = ev.message.stopReason === "end_turn" || ev.message.stopReason === "stop_sequence";
        const finalText = getText(ev.message.content);
        if (finalText.trim()) summary = finalText;
      }
    }
  } catch {
    return null;
  }
  return completed && !opts.signal?.aborted && summary.trim() ? summary.trim() : null;
}

/** Never commit a partially completed set of summaries. Reuse one small earlier
 * handoff verbatim, periodically consolidating it to prevent unbounded growth. */
export async function summarizeTranscript(
  provider: ModelProvider,
  model: string,
  messages: Message[],
  opts: SummaryOptions = {},
): Promise<Message | null> {
  const window = opts.contextWindow ?? 200_000;
  const limit = opts.maxChars ?? summaryBudgetChars(window);
  const current = () => !opts.signal?.aborted && opts.isCurrent?.() !== false;
  if (!current() || !messages.length) return null;
  const prior = messages[0].isMeta ? redactSecrets(getText(messages[0].content)) : "";
  const reuse = window >= 128_000 && messages.length > 1 && prior.startsWith("[context compacted]") &&
    estimateTokens(prior) <= 2048 && contextTokens(messages.slice(1)) > 4096;
  const source = reuse ? messages.slice(1) : messages;
  const blocks = renderHistory(source, limit);
  const segmented = window >= 128_000 && opts.maxChars === undefined;
  // Dense Latin logs can fit more characters in the same token allowance.
  const partChars = segmented ? 200_000 : limit;
  // Keep a parallel tool batch and its evidence together at segment boundaries.
  const units: string[] = [];
  for (let i = 0; i < blocks.length; i++) {
    if (i && source[i].content.some(b => b.type === "tool_result") &&
        source[i - 1].content.some(b => b.type === "tool_use")) {
      units[units.length - 1] += "\n\n" + blocks[i];
    } else units.push(blocks[i]);
  }
  // A summary request has no measured prefix. Keep the generic safety floor
  // and account for dense inputs such as encoded data before splitting.
  const modelEstimate = estimatorFor(provider.id, model);
  const estimate = modelEstimate === estimateTokens ? estimateTokens :
    (text: string) => Math.max(estimateTokens(text), modelEstimate(text));
  const parts = segmented ? groupMaterial(units, partChars, 80_000, estimate) : [blocks];
  // A huge pasted input must never fan out into unbounded paid calls. If
  // necessary distribute the available space over four chronological groups.
  const groups: string[][] = [];
  for (let i = 0; i < parts.length; i++) {
    const index = Math.floor(i * Math.min(4, parts.length) / parts.length);
    const group = groups[index] ??= [];
    for (const block of parts[i]) group.push(block);
  }
  const notes: string[] = [];
  const timeout = AbortSignal.timeout(120_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  for (const group of groups) {
    if (!current()) return null;
    const prompt = fitPrompt(group, opts, parts.length > 4 ? 80_000 : partChars, estimate);
    if (!prompt) {
      opts.onBudgetExceeded?.();
      if (notes.length) opts.onIncomplete?.();
      return null;
    }
    const result = signal.aborted ? null : await summarizePart(provider, model, prompt, { ...opts, signal });
    if (!result || !current()) {
      if (segmented || !current() || signal.aborted) opts.onIncomplete?.();
      return null;
    }
    notes.push(groups.length > 1 ? "Part " + (notes.length + 1) + "/" + groups.length + "\n" + result : result);
  }
  const prefix = reuse ? prior + "\n\nSubsequent work (newer changes take precedence):\n" :
    "[context compacted] Summary of the earlier conversation:\n\n";
  const handoff = prefix + notes.join("\n\n");
  const budget = Math.min(2048, Math.floor(window * 0.02), Math.floor(contextTokens(source) / 6));
  const supplement = missingEvidence(source, handoff, budget);
  const warning = parts.length > 4 ? "\n[History sampled. Verify exact details against original records.]" : "";
  return { role: "user", isMeta: true, content: [{ type: "text", text: handoff + supplement + warning }] };
}

/** Wire the summary + anchor + tail back together, always through the pair repairer. */
export function applySummary(split: SummarySplit, summary: Message): Message[] {
  const rebuilt = [...(split.anchor ? [split.anchor] : []), summary, ...split.tail];
  return repairToolPairs(rebuilt).messages;
}


/**
 * 单次预览的初始字符预算。大窗口的正式摘要另按每段 Token 和字符数限额分组。
 */
export function summaryBudgetChars(contextWindow = 200_000): number {
  const w = Math.max(2_000, Math.floor(contextWindow));
  const chars = Math.floor(w * 0.45 * 3.5);
  return Math.max(4_000, Math.min(120_000, chars));
}
