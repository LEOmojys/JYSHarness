import type { ModelProvider, ModelRequest, StreamEvent } from "../providers/types.ts";
import type { Usage } from "./types.ts";
import { estimateMessagesTokens } from "../util/tokens.ts";

export class TaskBudgetExceeded extends Error {}
// A string is the host's unique tool call ID in this batch, never a model
// supplied task_id. Direct, unbatched child requests still use true.
type Consumer = boolean | string;
type Share = { base: number; spent: number; pending: number };

/** One ledger per user message, shared by all child loops, summaries and retries.
 * The default stops delegating without interrupting an existing parent workflow.
 * An explicitly configured budget also limits the parent's requests. */
export class TaskBudget {
  readonly limit: number;
  readonly strict: boolean;
  private spent = 0;
  private reserved = 0;
  private parentInput = 0;
  private shares = new Map<string, Share>();

  constructor(limit?: number) {
    this.strict = !!limit;
    this.limit = limit || 500_000;
  }

  // Protect 60% for independent siblings (including queued work). Leave 40%
  // elastic. A downstream task must never withhold its prerequisite's budget.
  protect(ids: string[]) {
    if (ids.length < 2) return;
    const base = Math.floor(this.available(true) * 0.6 / ids.length);
    for (const id of ids) this.shares.set(id, { base, spent: 0, pending: 0 });
  }

  release(id: string) { this.shares.delete(id); }

  available(child: Consumer) {
    // Leave room to send the parent prefix again, include reports and answer.
    const reserve = child ? Math.max(Math.ceil(this.limit / 10), this.parentInput + 4096) : 0;
    let available = this.limit - this.spent - this.reserved - reserve;
    if (typeof child === "string") {
      for (const [id, share] of this.shares) if (id !== child) {
        available -= Math.max(0, share.base - share.spent - share.pending);
      }
    }
    return Math.max(0, available);
  }

  /** The summarizer normally falls back on errors. Budget exhaustion must
   * still stop the query instead of silently dropping older messages. */
  summaryProvider(provider: ModelProvider, estimate: (text: string) => number, child: Consumer,
    onBlocked: (error: TaskBudgetExceeded) => void): ModelProvider {
    const ledger = this;
    return {
      id: provider.id, model: provider.model,
      async *stream(req) {
        try {
          yield* ledger.stream(provider, req, estimate(req.system) + estimateMessagesTokens(req.messages, estimate), child, true);
        } catch (error) {
          if (error instanceof TaskBudgetExceeded) onBlocked(error);
          throw error;
        }
      },
    };
  }

  async *stream(provider: ModelProvider, req: ModelRequest, estimated: number, child: Consumer, summary = false): AsyncGenerator<StreamEvent> {
    const input = Math.ceil(estimated);
    const share = typeof child === "string" ? this.shares.get(child) : undefined;
    const available = child || this.strict ? this.available(child) : Infinity;
    const maxTokens = Math.min(req.maxTokens, available - input);
    if (maxTokens < 1) throw new TaskBudgetExceeded(child && this.available(true) > input
      ? "本次请求会占用其他子任务的预留额度。请在其他任务结束后重新评估剩余预算。"
      : child
      ? "子任务可用 Token 预算不足，已为主任务保留复核和回答额度。请直接收尾，不要重复委派。"
      : "本次任务剩余 Token 预算不足以发送下一次请求，已停止。");
    const reservation = input + maxTokens;
    this.reserved += reservation;
    if (share) share.pending += reservation;
    let usage: Usage | undefined;
    let received = false;
    try {
      for await (const ev of provider.stream({ ...req, maxTokens })) {
        received = true;
        if (ev.type === "done") usage = ev.message.usage;
        yield ev;
      }
    } finally {
      this.reserved -= reservation;
      const actualInput = usage && usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheCreationTokens ?? 0);
      const measured = usage && actualInput !== undefined ? actualInput + usage.outputTokens : 0;
      // Charge the full reservation on interrupted or unmetered output.
      const cost = Number.isSafeInteger(measured) && measured > 0 ? measured : received ? reservation : 0;
      this.spent += cost;
      if (share) {
        share.pending -= reservation;
        share.spent += cost;
      }
      if (!child && !summary && received) this.parentInput = actualInput || input;
    }
  }
}
