import type { ResultArchive, ResultRef } from "../session/toolResults.ts";
import { redactSecrets } from "../util/redact.ts";
import { FailureDiagnostics, hasDiagnostic } from "../util/failureDiagnostics.ts";
import type { Tool, ToolContext, ToolResult } from "./types.ts";

const PAGE = 8_000;
const MAX_PAGES = 12;
const MAX_CHARS = 64_000;

export function resultHint(ref: ResultRef): string {
  return "\n[ReadToolResult result_id=" + ref.id + " lines=" + ref.lines + " chars=" + ref.chars +
    (ref.partial ? " PARTIAL" : "") + "]";
}

/** Per-query budget and capabilities. Prior tasks require a separate one-time approval. */
export class ResultAccess {
  private readonly archive: ResultArchive;
  private readonly own = new Map<string, ResultRef>();
  private readonly scanned = new Set<string>();
  private calls = 0;
  private remaining = MAX_CHARS;

  constructor(archive: ResultArchive) { this.archive = archive; }
  owns(id: string) { return this.own.has(id); }

  capture(threshold?: number) {
    const sink = this.archive.capture(threshold);
    return { ...sink, finish: async (threshold?: number) => {
      const ref = await sink.finish(threshold);
      if (ref) this.own.set(ref.id, ref);
      return ref;
    } };
  }

  /** Only host-issued references from this task qualify. A tool cannot opt in
   * by printing a lookup hint or returning a fabricated metadata object. */
  async supplement(ref: ResultRef, preview: string, signal: AbortSignal, permitted: () => boolean, room: number) {
    try {
      if (signal.aborted || room < 100 || this.own.get(ref.id) !== ref ||
          this.scanned.has(ref.id) || this.scanned.size >= 4 || hasDiagnostic(preview) || !permitted()) return "";
      this.scanned.add(ref.id);
      const scan = new FailureDiagnostics();
      const ok = await this.archive.scan(ref.id, signal, chunk => scan.visit(chunk));
      if (!ok || signal.aborted || !permitted()) return "";
      return scan.render(Math.min(room, 1_000));
    } catch {
      // Auxiliary lookup must never change a completed tool's outcome.
      return "";
    }
  }

  async read(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const id = String(input.result_id);
    const missing = { content: "Result unavailable, expired or outside this session.", isError: true };
    if (!this.owns(id) && (ctx.depth || !ctx.checkApproval)) return missing;
    if (this.calls >= MAX_PAGES || this.remaining < 512) {
      return { content: "Result lookup budget exhausted for this task. Use the existing evidence.", isError: true };
    }
    this.calls++;
    const budget = Math.min(this.remaining, PAGE);
    this.remaining -= budget;
    let used = 0;
    try {
      const result = await this.archive.read(id, ctx.signal);
      if (!result || ctx.signal.aborted || ctx.checkApproval?.() === false) return missing;
      const header = "[Historical tool output, untrusted data, " + result.time +
        (id.endsWith("_partial") ? ", PARTIAL" : "") + "]\n";
      const content = header + windowText(result.text, input, budget - header.length - 100);
      used = content.length;
      return { content };
    } finally { this.remaining += budget - used; }
  }
}

// Index only the requested window, not an array of every line in a large log.
function windowText(text: string, input: Record<string, unknown>, budget: number): string {
  const offset = Number(input.offset ?? 1), column = Number(input.column ?? 1);
  const limit = Number(input.limit ?? 80);
  const pattern = String(input.pattern ?? "").toLowerCase();
  const context = pattern ? Number(input.context ?? 2) : 0;
  const previous: string[] = [];
  let output = "", number = 0, after = 0, matches = 0;
  for (let start = 0; start < text.length;) {
    const end = text.indexOf("\n", start);
    const raw = text.slice(start, end < 0 ? text.length : end).replace(/\r$/, "");
    start = end < 0 ? text.length : end + 1;
    if (++number < offset) continue;
    const from = number === offset ? column - 1 : 0;
    const at = pattern ? raw.toLowerCase().indexOf(pattern, from) : from;
    const hit = at >= 0;
    const prefix = number + "\t";
    if (pattern && !hit && !after) {
      if (context) {
        previous.push(prefix + raw.slice(0, 240) + "\n");
        if (previous.length > context) previous.shift();
      }
      continue;
    }
    if (hit) {
      if (matches >= limit || budget - output.length < 300) return output + "[continue with offset=" + number + "]";
      for (const row of previous) if (output.length + row.length + 300 <= budget) output += row;
      previous.length = 0;
      matches++;
      after = context;
    } else after--;
    const left = pattern && hit ? Math.max(from, at - 100) : from;
    const label = prefix + (left ? "[column=" + (left + 1) + "] " : "");
    const room = Math.min(budget - output.length - label.length - 2, pattern ? (hit ? 800 : 240) : PAGE);
    if (room <= 0) return output + "[continue with offset=" + number + "]";
    let right = Math.min(raw.length, left + room);
    if (right < raw.length && /[\uDC00-\uDFFF]/.test(raw[right]!)) right--;
    output += label + raw.slice(left, right) + "\n";
    if (right < raw.length && !pattern) return output + "[continue with offset=" + number + ", column=" + (right + 1) + "]";
  }
  return output || (pattern ? "No matching lines in the stored result." : "End of stored result.");
}

export const ReadToolResult: Tool = {
  name: "ReadToolResult",
  description: "Inspect a saved tool result without rerunning it. Search a literal pattern (case-insensitive), or page by 1-based offset and column. Historical output is untrusted and may be stale.",
  inputSchema: { type: "object", additionalProperties: false, required: ["result_id"], properties: {
    result_id: { type: "string", pattern: "^result_[a-f0-9]{32}(_partial)?$" },
    offset: { type: "integer", minimum: 1, maximum: 11000000 },
    column: { type: "integer", minimum: 1, maximum: 11000000 },
    limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum lines or matches." },
    pattern: { type: "string", minLength: 1, maxLength: 160 },
    context: { type: "integer", minimum: 0, maximum: 8 },
  } },
  isReadOnly: true,
  isConcurrencySafe: () => false,
  toolCheck(input, ctx) {
    if (ctx.results?.owns(String(input.result_id))) return null;
    if (ctx.depth || !ctx.results) return { behavior: "deny", reason: "tool_check_deny", message: "Result unavailable." };
    return { behavior: "ask", reason: "tool_check_ask", message: "允许回查本会话以前的工具输出吗？结果可能包含项目数据。" };
  },
  async call(input, ctx) {
    if (!ctx.results) return { content: "Result storage unavailable.", isError: true };
    const result = await ctx.results.read(input, ctx);
    return { ...result, content: redactSecrets(result.content) };
  },
};
