import type { Message, ToolResultBlock } from "../core/types.ts";

// Retire four batches together, leaving 4–7 recent batches intact. This keeps
// the projected prefix stable between retirements so it can still be cached.
const RETIRE_BATCH = 4;
const VERBOSE_TOOLS = new Set(["Read", "Grep", "Glob", "Bash", "JobOutput"]);
const EXCERPT_LIMIT = 1_200;
const FAILURE_LIMIT = 3_600;
const DIAGNOSTIC = /\b(?:assertionerror|assertion failed|traceback|exception|failed|error)\b/i;

function excerpt(result: ToolResultBlock, tool: string): ToolResultBlock {
  const original = result.content;
  // Bash transcripts also encode the exit status in the output itself.
  const failed = result.is_error || /^(?:exit_code=-?[1-9]\d*\b|exit_code=null\b)/.test(original);
  const limit = failed ? FAILURE_LIMIT : EXCERPT_LIMIT;
  if (original.length <= limit) return result;

  const headEnd = Math.floor(limit * (failed ? 0.2 : 0.3));
  const tailStart = original.length - Math.floor(limit * (failed ? 0.5 : 0.6));
  let diagnostics = "";
  if (failed) {
    const seen = new Set<string>();
    for (const raw of original.slice(headEnd, tailStart).split(/\r?\n/)) {
      const line = raw.trim();
      if (!DIAGNOSTIC.test(line) || seen.has(line)) continue;
      seen.add(line);
      diagnostics += line.slice(0, 250) + "\n";
      if (diagnostics.length >= 800) break;
    }
    diagnostics = diagnostics.slice(0, 800);
  }
  const hint = tool === "Read" ? " Use a targeted Read for omitted lines if needed." : "";
  return {
    ...result,
    content: original.slice(0, headEnd) + "\n[Older tool output shortened." + hint + "]\n" +
      diagnostics + original.slice(tailStart),
  };
}

/** Build the model-facing history without changing the transcript or tool pair IDs. */
export function projectModelHistory(messages: Message[]): Message[] {
  const batches: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.content.some((block) => block.type === "tool_result")) batches.push(i);
  }
  const retired = Math.floor((batches.length - RETIRE_BATCH) / RETIRE_BATCH) * RETIRE_BATCH;
  if (retired <= 0) return messages;

  const cutoff = batches[retired - 1]!;
  const tools = new Map<string, string>();
  let projected: Message[] | undefined;
  for (let i = 0; i <= cutoff; i++) {
    const message = messages[i]!;
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type === "tool_use") tools.set(block.id, block.name);
      if (block.type !== "tool_result") return block;
      const name = tools.get(block.tool_use_id);
      tools.delete(block.tool_use_id);
      if (!name || !VERBOSE_TOOLS.has(name)) return block;
      const short = excerpt(block, name);
      if (short !== block) changed = true;
      return short;
    });
    if (changed) {
      projected ??= messages.slice();
      projected[i] = { ...message, content };
    }
  }
  return projected ?? messages;
}
