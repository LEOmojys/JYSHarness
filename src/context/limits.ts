import type { ModelProvider } from "../providers/types.ts";

/** Fallback estimates, not a claim about the deployment behind a model alias. */
export function inferContextWindow(model: string): number {
  const id = model.trim().toLowerCase().split("/").pop() ?? "";
  if (/^deepseek-(?:flash|v4(?:[.]1)?-(?:flash|pro))(?:-|$)/.test(id)) return 1_000_000;
  if (/^gpt-4[.]1(?:-|$)|^gemini-(?:1[.]5|2|3)/.test(id)) return 1_000_000;
  if (/^claude|^o[134](-|$)/.test(id)) return 200_000;
  if (/^(?:gpt-4o|gpt-4-turbo|gpt-5|deepseek|qwen|kimi|moonshot|glm|mock)/.test(id)) return 128_000;
  return 32_000;
}

export function validWindow(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 2_000;
}

export function windowFor(provider: ModelProvider, model: string, override?: number): number {
  if (validWindow(override)) return override;
  const reported = provider.modelLimits?.(model)?.contextWindow;
  return validWindow(reported) ? reported : inferContextWindow(model);
}

export function outputCap(provider: ModelProvider, model: string): number {
  const limit = provider.modelLimits?.(model)?.maxOutputTokens;
  if (limit && Number.isSafeInteger(limit) && limit > 0) return limit;
  if (provider.id === "openai" && /^gpt-4[.]1(?:-|$)/i.test(model)) return 32_768;
  if (provider.id === "anthropic" && /^claude-(sonnet|haiku)-4-5(?:-|$)/i.test(model)) return 64_000;
  if (provider.id === "deepseek" && /^deepseek-(?:flash|v4(?:[.]1)?-flash)(?:-|$)/i.test(model)) return 384_000;
  return Infinity;
}

/** Reserve space for wire-format overhead. Never round an exhausted window up to one token. */
export function outputBudget(window: number, input: number, requested: number): number {
  const headroom = Math.max(128, Math.ceil(window * 0.01));
  return Math.max(0, Math.floor(Math.min(requested, window - Math.ceil(input) - headroom)));
}
