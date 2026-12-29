/**
 * Token estimation. We intentionally avoid a tokenizer dependency: a coarse
 * estimator is enough for compaction thresholds, and CJK-aware counting keeps
 * it usable for Chinese sessions (Latin ≈ 4 chars/token, CJK ≈ 1 char/token).
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff)
    ) cjk++;
  }
  const rest = text.length - cjk;
  return Math.ceil(cjk * 1.0 + rest / 3.6) + 4;
}

/**
 * DeepSeek Flash only. Estimate short local spans so a JSON attachment does
 * not reclassify the whole conversation. Coefficients are deliberately
 * approximate; usage and exact counts still take priority.
 */
export function estimateFlashTokens(text: string): number {
  if (text.length < 256) return estimateTokens(text);
  let total = 0;
  for (let start = 0; start < text.length; start += 4096) {
    const block = text.slice(start, start+4096);
    let cjk = 0, other = 0, digits = 0, punctuation = 0, space = 0, upper = 0, lower = 0;
    for (let i = 0; i < block.length; i++) {
      const c = block.charCodeAt(i);
      if (c >= 0x4e00 && c <= 0x9fff) cjk++;
      else if (c > 127) other++;
      else if (c >= 48 && c <= 57) digits++;
      else if (c >= 65 && c <= 90) upper++;
      else if (c >= 97 && c <= 122) lower++;
      else if (c <= 32) space++;
      else punctuation++;
    }
    const ascii = block.length - cjk - other;
    let divisor = 3.6;
    if (ascii >= 100) {
      if (space < ascii * .04 && lower > ascii * .2 && upper > ascii * .2 && digits > ascii * .06 &&
          punctuation < ascii * .09) divisor = 1.4;
      else if (digits > ascii * .55) divisor = 2.05;
      else if (digits > ascii * .23) divisor = 2.25;
      else if (punctuation > ascii * .085) divisor = space > ascii * .25 ? 3.5 : 2.95;
      else if (space > ascii * .1 && digits < ascii * .025 && punctuation < ascii * .05) divisor = 4.8;
    }
    total += cjk * .65 + other + ascii / divisor;
  }
  return Math.ceil(total) + 4;
}

export function estimatorFor(provider: string, model: string) {
  return provider === "deepseek" && model.toLowerCase() === "deepseek-flash"
    ? estimateFlashTokens : estimateTokens;
}

/** Immutable request messages, scoped to one model and one user turn. */
export type MeasuredPrefix = { view: readonly object[]; input: number; raw: number };

export function extendedBudget(previous: MeasuredPrefix | undefined, view: readonly object[], raw: number, factor: number) {
  if (!previous || view.length < previous.view.length || raw < previous.raw ||
      !previous.view.every((m, i) => m === view[i])) return undefined;
  return previous.input + Math.ceil((raw - previous.raw) * Math.max(1, factor)) + 32;
}

/** The session meter and the automatic compaction trigger share this estimate. */
export function estimateToolTokens(tools: { name: string; description: string; inputSchema: unknown }[], estimate = estimateTokens): number {
  return tools.reduce((sum, t) => sum + estimate(t.name + t.description + JSON.stringify(t.inputSchema)), 0);
}

export function estimateMessagesTokens(
  messages: { content: { type: string; text?: string; content?: string; input?: unknown; name?: string; images?: unknown[] }[] }[],
  estimate = estimateTokens,
): number {
  let total = 0;
  for (const m of messages) {
    for (const b of m.content) {
      // Base estimate excludes display-only reasoning. queryLoop adds any model-specific replay.
      if (b.type === "thinking") continue;
      if (b.type === "text") total += estimate(b.text ?? "");
      else if (b.type === "tool_result") total += estimate(b.content ?? "") + (b.images?.length ?? 0) * 1200;
      else if (b.type === "tool_use")
        total += estimate((b.name ?? "") + JSON.stringify(b.input ?? {}));
      else if (b.type === "image") total += 1200; // provider-side image cost, roughly
    }
    total += 4;
  }
  return total;
}

/**
 * 估算器校准。
 *
 * 我们的估算永远是启发式的（Latin 3.6 字符/token、CJK 1 字符/token），而
 * 服务端每次都会回报**真实** inputTokens。两者的比值就是这台机器 + 这个模型
 * 的实际偏差 —— 用它修正阈值，压缩时机才会准。
 *
 * 设计上刻意保守：
 *   - 指数滑动平均（EMA），单次异常不会把系数带飞；
 *   - 夹在 0.5–2.0，避免"估算偏小 10 倍"这种异常让压缩疯狂触发；
 *   - 至少 3 个样本才生效，冷启动不猜。
 */
export class TokenCalibrator {
  private ema: number | null = null;
  private samples = 0;

  record(estimated: number, actual: number): void {
    if (estimated <= 0 || actual <= 0) return;
    const ratio = actual / estimated;
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    this.samples++;
    this.ema = this.ema === null ? ratio : this.ema * 0.7 + ratio * 0.3;
  }

  /** 用于"把估算往上/下修正"的系数；样本不足时返回 1。 */
  factor(): number {
    if (this.samples < 3 || this.ema === null) return 1;
    return Math.min(2, Math.max(0.5, this.ema));
  }

  stats(): { samples: number; factor: number } {
    return { samples: this.samples, factor: this.factor() };
  }

  reset(): void {
    this.ema = null;
    this.samples = 0;
  }
}
