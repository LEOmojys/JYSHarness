import { diagnostics } from "../util/excerpts.ts";
import { MAX_SKILLS_LISTED } from "./skills.ts";
/**
 * 工具调度的分组规则与结果反馈（从 query.ts 抽出，控制单文件规模）。
 *
 * 只读调用由 registry.partitionCalls() 聚成并行批；这里补上"写操作"的那一半：
 * 不同文件的 Edit/Write 彼此独立，可以一起跑；同文件必须保序；Bash 这类
 * 无法判定目标的调用永远单独执行。
 *
 * 重复工具调用和验证命令只提供提示，执行结果始终来自工具本身。
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { realResolve } from "../sandbox/paths.ts";
import { stableKey } from "../util/async.ts";
import type { CallBatch, PreparedCall } from "../tools/registry.ts";
import type { Tool } from "../tools/types.ts";
import type { Message } from "./types.ts";
import type { HarnessEvent } from "./events.ts";

/** 文件写工具的目标路径；判定不了就返回 null（调用按原串行语义执行）。 */
export function writeTarget(call: PreparedCall, cwd: string): string | null {
  const name = call.request.name;
  if (name !== "Edit" && name !== "Write") return null;
  const raw = call.request.input?.file_path;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const target = realResolve(resolve(cwd, raw));
  return process.platform === "win32" ? target.toLowerCase() : target;
}

export interface WriteGroup {
  calls: PreparedCall[];
  /** 组内最后一个批次下标；调用方从 endIndex + 1 继续。 */
  endIndex: number;
}

/**
 * 从 batches[startIndex] 开始收集一个"可并行写"分组。
 * 遇到只读批、多调用批、无法判定目标的调用、重复目标或超过上限就停下。
 */
export function collectWriteGroup(
  batches: CallBatch[],
  startIndex: number,
  cwd: string,
  limit: number,
): WriteGroup {
  const first = batches[startIndex]!.calls[0]!;
  const calls = [first];
  const target = writeTarget(first, cwd);
  if (!target) return { calls, endIndex: startIndex };
  const targets = new Set([target]);
  let endIndex = startIndex;
  while (endIndex + 1 < batches.length && calls.length < limit) {
    const next = batches[endIndex + 1]!;
    if (next.concurrencySafe || next.calls.length !== 1) break;
    const call = next.calls[0]!;
    const target = writeTarget(call, cwd);
    if (!target || targets.has(target)) break;
    targets.add(target);
    calls.push(call);
    endIndex++;
  }
  return { calls, endIndex };
}

export interface RepeatTracker {
  recentCallResults: Map<string, { fingerprint: string; count: number }>;
  commandFamilies: Map<string, number>;
}

/**
 * 只读验证命令的"族"：git status / git diff 参数千变万化，但它们是同一件事。
 * 族级计数才能识别"反复确认工作区"这类循环，精确命令比较会被 --short 之类绕过。
 */
export function commandFamily(name: string, input: Record<string, unknown>): string | null {
  if (name !== "Bash") return null;
  const command = String(input.command ?? "").replace(/\s+/g, " ").trim();
  if (!command) return null;
  const git = /(?:^|;|\|\||&&)\s*git\s+(?:--no-pager\s+)?([a-z][a-z-]*)/.exec(command);
  if (git) return "git:" + git[1];
  if (/(^|\s)(pytest|py\.test)\b|python\d?(\.exe)?\s+-m\s+pytest/.test(command)) return "pytest";
  return null;
}

/** 记录一次验证族调用；第二次起告诉模型不必再确认。 */
export function noteFamilyRepeat(tracker: RepeatTracker, family: string | null): string {
  if (!family) return "";
  const count = (tracker.commandFamilies.get(family) ?? 0) + 1;
  tracker.commandFamilies.set(family, count);
  if (count !== 2) return "";
  return (
    "\n\n[harness] You already ran a " + family + " command in this task. " +
    "If the earlier result answers the same question, use it instead of re-checking."
  );
}

/**
 * 记录一次调用结果；同一调用连续第三次返回完全相同的内容时，返回一句提示。
 * 只提示、不拦截：只读工具重读同一文件是合法的，模型自己判断要不要换策略。
 */
export function noteRepeat(
  tracker: RepeatTracker,
  name: string,
  input: Record<string, unknown>,
  content: string,
  isError: boolean,
): string {
  // description 只是给人看的标签，不同描述不该算作不同调用。
  const keyInput = name === "Bash" ? { ...input, description: undefined } : input;
  const callKey = name + ":" + createHash("sha256").update(stableKey(keyInput)).digest("hex");
  const fingerprint = createHash("sha256").update(isError ? "1" : "0").update(content).digest("hex");
  const previous = tracker.recentCallResults.get(callKey);
  const repeats = previous?.fingerprint === fingerprint ? previous.count + 1 : 1;
  if (!previous && tracker.recentCallResults.size >= 256) {
    const oldest = tracker.recentCallResults.keys().next().value;
    if (oldest !== undefined) tracker.recentCallResults.delete(oldest);
  }
  tracker.recentCallResults.set(callKey, { fingerprint, count: repeats });
  if (repeats !== 3) return "";
  return (
    "\n\n[harness] This exact tool call has returned the same result three times. " +
    "Do not repeat it again unchanged; change the approach, batch related work, or finish."
  );
}

/** 重复调用 + 验证族两类反馈，合并成一段追加到工具结果末尾的文字。 */
export function toolFeedback(state: RepeatTracker, call: PreparedCall, content: string, isError: boolean): string {
  return (
    noteRepeat(state, call.request.name, call.request.input, content, isError) +
    noteFamilyRepeat(state, commandFamily(call.request.name, call.request.input))
  );
}

/** 追加一条仅模型可见的临时提示（不落盘、不算用户输入）。 */
export function pushMetaNote(
  state: { messages: Message[] },
  onState: ((messages: Message[]) => void) | undefined,
  text: string,
): void {
  state.messages = [
    ...state.messages,
    { role: "user", isMeta: true, content: [{ type: "text", text }] },
  ];
  try {
    onState?.(state.messages);
  } catch {
    /* best-effort state mirror */
  }
}

/** Mirror a changed history and optionally persist its newest message.
 * A mirror failure must not suppress the independent persistence attempt. */
export function* syncHistory(
  messages: Message[],
  target: { onState?: (history: Message[]) => void; persist?: (message: Message) => void },
  append = false,
): Generator<HarnessEvent> {
  try {
    target.onState?.(messages);
  } catch (err) {
    yield { type: "notice", level: "warn", text: "onState failed: " + (err instanceof Error ? err.message : String(err)) };
  }
  if (!append || !messages.length) return;
  try {
    target.persist?.(messages[messages.length - 1]);
  } catch (err) {
    yield { type: "notice", level: "warn", text: "persist failed: " + (err instanceof Error ? err.message : String(err)) };
  }
}

export interface TimingSource {
  modelMs: number;
  toolMs: number;
  ttftTotal: number;
  ttftCount: number;
  steps: number;
}

/** 累计耗时快照：模型 / 工具 / 首 token 平均 / 步数。 */
export function timingEvent(state: TimingSource): {
  type: "timing";
  modelMs: number;
  toolMs: number;
  ttftAvgMs: number | null;
  steps: number;
} {
  return {
    type: "timing",
    modelMs: state.modelMs,
    toolMs: state.toolMs,
    ttftAvgMs: state.ttftCount ? Math.round(state.ttftTotal / state.ttftCount) : null,
    steps: state.steps,
  };
}

/**
 * 只暴露当前真的能用的工具：没有技能时隐藏 Skill。
 * 长任务里每轮都要为工具 schema 付 token，留一个必然失败的工具不划算。
 */
export function visibleTools(tools: Tool[], count: number): Tool[] {
  return tools.filter(t => (t.name !== "Skill" || count > 0) && (t.name !== "SkillSearch" || count > MAX_SKILLS_LISTED));
}

/** Compare the version actually opened by the tool, before any post-hook can change it. */
export function checkObservation(readFiles: Map<string, string>, abs: string, version: string | null): string | null {
  const seen = readFiles.get(abs);
  if (!seen && version === null) return null;
  if (!seen) {
    return "Blocked: read " + abs + " before editing it. Call Read first, then retry this edit unchanged.";
  }
  if (seen !== version) {
    return "Blocked: " + abs + " changed since you last read it. Read it again, then retry this edit.";
  }
  return null;
}

export const PRUNE_BUDGET = 20_000;

/** Keep middle diagnostics even when a long result needs a shorter model view. */
export function pruneResult(content: string): string {
  if (content.length <= PRUNE_BUDGET) return content;
  const head = Math.floor(PRUNE_BUDGET * 0.6);
  const middle = diagnostics(content.slice(head, -(PRUNE_BUDGET - head - 800)), 800);
  const tail = PRUNE_BUDGET - head - middle.length;
  const omitted = content.length - PRUNE_BUDGET;
  const marker = "\n\n[... middle pruned: " + omitted + " chars ...]\n\n";
  return content.slice(0, head) + marker + middle + content.slice(-tail);
}
