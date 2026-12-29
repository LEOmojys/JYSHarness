/**
 * Core message / content types for the harness.
 *
 * Deliberately provider-neutral: adapters translate to/from Anthropic and
 * OpenAI wire formats. Mirrors `src/types/message.ts` in Claude Code.
 */

export type TextBlock = { type: "text"; text: string };

export type ToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** A malformed wire payload must never be treated as a valid zero-argument call. */
  inputError?: string;
};

export type ToolResultBlock = {
  images?: ImageBlock[];
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
};

export type ImageBlock = {
  type: "image";
  /** e.g. image/png */
  mediaType: string;
  /** base64 payload, no data: prefix */
  data: string;
  name?: string;
};

/** 推理过程（DeepSeek 的 reasoning_content / Anthropic 的 thinking）。
 *  默认只展示；同一 DeepSeek 模型的工具请求可回传带来源标识的原始内容。 */
export interface ThinkingBlock {
  type: "thinking";
  text: string;
  deepseekToolModel?: string;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ImageBlock | ThinkingBlock;

export type Role = "user" | "assistant";

export interface Message {
  role: Role;
  content: ContentBlock[];
  /** Injected by the harness (recovery prompts, hook feedback). Rendered dim, never shown as user input. */
  isMeta?: boolean;
  /** Bookkeeping for compaction / resume. */
  id?: string;
  /** Host-only snapshot on an actual user turn. Never infer this from a model summary. */
  delegationRules?: { scope?: string[]; constraints?: string[]; acceptance_criteria?: string[] };
}

export type StopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "stop_sequence"
  | "error";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Tokens served from the provider's prompt cache (billed at a discount). */
  cacheReadTokens?: number;
  /** Tokens written into the cache this turn (billed at a premium). */
  cacheCreationTokens?: number;
}

export function addUsage(total: Usage, usage: Usage) {
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"] as const) {
    const value = usage[key] ?? 0;
    if (Number.isSafeInteger(value) && value >= 0) total[key] = (total[key] ?? 0) + value;
  }
}

export interface AssistantMessage extends Message {
  role: "assistant";
  stopReason: StopReason;
  usage?: Usage;
}

export function textBlock(text: string): TextBlock {
  return { type: "text", text };
}

export function userMessage(text: string, isMeta = false): Message {
  return { role: "user", content: [textBlock(text)], isMeta };
}

export function userMessageWithImages(
  text: string,
  images: { mediaType: string; data: string; name?: string }[],
): Message {
  const content: ContentBlock[] = images.map((img) => ({
    type: "image" as const,
    mediaType: img.mediaType,
    data: img.data,
    name: img.name,
  }));
  if (text.trim()) content.push(textBlock(text));
  return { role: "user", content };
}

export function toolResultMessage(results: ToolResultBlock[]): Message {
  return { role: "user", content: results };
}

export function getText(content: ContentBlock[]): string {
  return content
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

