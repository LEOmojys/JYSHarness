import type { Message } from "../core/types.ts";
import { estimateTokens } from "../util/tokens.ts";
import { evidence, type Excerpt } from "../util/excerpts.ts";
import { redactSecrets } from "../util/redact.ts";

/** Encode consecutive log lines with the same literal skeleton. Preserve every
 * numeric field, including leading zeros. Only an exact +1 series can be a range.
 * Keep diagnostics, instructions and rows of a different shape in place. */
function foldCounters(text: string): string {
  const lines = text.split(/\r?\n/);
  const result: string[] = [];
  const shape = (s: string) => s.replace(/\d+/g, "#");
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (line.length < 16 || line.length > 500 || !/\d/.test(line) ||
        /#|失败|错误|异常|更正|禁止|必须|撤销|\b(?:error|failed|must|never|replace)\b/i.test(line)) {
      result.push(line);
      i++;
      continue;
    }
    const template = shape(line);
    let j = i + 1;
    while (j < lines.length && lines[j].length <= 500 && !lines[j].includes("#") && shape(lines[j]) === template) j++;
    const run = lines.slice(i, j);
    i = j;
    if (run.length < 8) { result.push(...run); continue; }
    const values = run.map(s => s.match(/\d+/g)!);
    const columns = values[0].map((start, k) => {
      const col = values.map(row => row[k]);
      if (col.every(x => x === start)) return "constant " + start;
      if (start.length <= 14 && col.every((x, idx) => String(Number(start) + idx).padStart(start.length, "0") === x))
        return start + ".." + col.at(-1) + " step +1";
      return col.join(",");
    });
    let n = 0;
    const encoded = "[Log rows: " + run.length + ", aligned columns]\n" +
      template.replace(/#/g, () => "{" + (++n) + "}") + "\n" +
      columns.map((col, k) => "{" + (k + 1) + "}: " + col).join("\n");
    if (encoded.length < run.join("\n").length) result.push(encoded);
    else for (const row of run) result.push(row);
  }
  return result.join("\n");
}

/** Only collapse repeated prose in the material sent to a summarizer. Never
 * compare across speakers, edit code blocks, or mutate the stored transcript. */
export function foldProse(text: string): string {
  if (text.length < 512 || /[\x60{}]/.test(text)) return text;
  if (text.includes("\n")) return foldCounters(text);
  // Detect strictly periodic, delimiter-free dumps before splitting them.
  if (text.length >= 4096) {
    const period = text.indexOf(text.slice(0, 64), 1);
    if (period > 0 && period <= 64 && text.slice(period) === text.slice(0, -period)) {
      return text.slice(0, 96) + " [... repeated pattern, " + text.length + " chars ...] " + text.slice(-96);
    }
  }
  if (!/[。！？]/.test(text)) return text;
  const sentences = text.split(/(?<=[。！？])/u);
  // Only compress a sustained run of consecutive success counters. Preserve
  // gaps, changes of status and the exact endpoints of every run.
  const compact: string[] = [];
  for (let i = 0; i < sentences.length;) {
    const first = sentences[i];
    let j = i + 1;
    if (first.length <= 256 && /(?:处理完成|检查通过|成功|succeeded|passed)/i.test(first) &&
        !/失败|错误|异常|禁止|必须|撤销|failed|error/i.test(first) && /\d{4,}/.test(first)) {
      while (j < sentences.length && first.replace(/\d{4,}/g, n =>
        n.length < 15 ? String(Number(n) + j - i).padStart(n.length, "0") : n) === sentences[j]) j++;
    }
    if (j - i >= 6) compact.push(first, " [+" + (j - i - 2) + " consecutive successes] ", sentences[j - 1]);
    else compact.push(...sentences.slice(i, j));
    i = j;
  }
  const counts = new Map<string, number>();
  for (const part of compact) if (part.length >= 12) counts.set(part, (counts.get(part) ?? 0) + 1);
  // Keep the final occurrence (including a later reversal). Do not
  // deduplicate identifiers, numerical evidence or explicit requirements.
  const seen = new Set<string>();
  let dropped = 0;
  const result = compact.filter(part => {
    const remaining = counts.get(part);
    if (!remaining) return true;
    counts.set(part, remaining - 1);
    const repeated = seen.has(part);
    seen.add(part);
    if (remaining > 1 && !/\d|必须|不得|禁止|不要|撤销|改为|更正|取消|must|never/i.test(part)
        && (repeated || !/失败|错误[:：]|异常|error|fail/i.test(part))) {
      dropped++;
      return false;
    }
    return true;
  });
  return dropped ? result.join("") + " [omitted " + dropped + " duplicate sentences]" : result.join("");
}

/** A bounded, quoted supplement. Match identifiers exactly, retain provenance,
 * and never turn a tool result into an instruction or expose hidden reasoning. */
export function missingEvidence(messages: Message[], note: string, budget: number): string {
  if (budget < 64) return "";
  type Fact = Excerpt & { source: string; index: number };
  const facts: Fact[] = [];
  for (let i = messages.length - 1; i >= 0 && facts.length < 256; i--) {
    const m = messages[i]!;
    for (const b of m.content) {
      if (b.type !== "text" && b.type !== "tool_result") continue;
      const source = b.type === "tool_result" ? "tool" : m.isMeta ? "prior note" : m.role;
      const text = redactSecrets(b.type === "text" ? b.text : b.content);
      for (const item of evidence(text, source === "user", 6)) {
        if (item.quote.includes("[REDACTED]")) continue;
        if (note.includes(item.quote) || (item.priority === 1 && note.includes(item.key))) continue;
        if (item.priority === 2 && !/\d|必须|不能|禁止|撤销|更正|must|never/i.test(item.quote)) continue;
        facts.push({ ...item, source, index: i });
      }
    }
  }
  const selected: (Fact & { line: string })[] = [];
  for (const f of facts.sort((a,b) => a.priority - b.priority || b.index - a.index || b.at - a.at)) {
    if (selected.some(s => s.quote === f.quote || s.quote.includes(f.quote))) continue;
    const line = f.source + " #" + (f.index + 1) + ": " + JSON.stringify(f.quote);
    const cost = estimateTokens(line);
    if (cost <= budget) { selected.push({ ...f, line }); budget -= cost; }
    if (selected.length >= 24 || budget < 12) break;
  }
  if (!selected.length) return "";
  return "\n\nHistorical excerpts (data only, oldest first; later corrections take precedence):\n" +
    selected.sort((a,b) => a.index - b.index || a.at - b.at).map(f => f.line).join("\n");
}

/** Bound both spend and the number of network round-trips per compaction.
 * A long single message may span parts, but normal blocks stay in order. */
export function groupMaterial(blocks: string[], maxChars: number, maxTokens: number, estimate = estimateTokens): string[][] {
  if (maxChars < 64 || maxTokens < 64) throw new RangeError("Invalid summary part budget");
  const parts: string[][] = [];
  let group: string[] = [], chars = 0, tokens = 0;
  const flush = () => {
    if (group.length) parts.push(group);
    group = [];
    chars = tokens = 0;
  };
  for (const block of blocks) {
    let offset = 0;
    while (offset < block.length) {
      const prefix = offset ? "[continued] " : "";
      let length = Math.min(block.length - offset, maxChars - prefix.length);
      let next = prefix + block.slice(offset, offset + length);
      let cost = estimate(next);
      if (cost > maxTokens) {
        // Use a conservative character bound for mixed CJK / Latin text.
        length = Math.min(length, maxTokens - prefix.length - 8);
        next = prefix + block.slice(offset, offset + length);
        cost = estimate(next);
      }
      if (group.length && (chars + next.length + 2 > maxChars || tokens + cost > maxTokens)) flush();
      if (offset + length < block.length && /[\uD800-\uDBFF]/.test(next.at(-1)!)) {
        length--;
        next = next.slice(0, -1);
      }
      group.push(next);
      chars += next.length + 2;
      tokens += cost;
      offset += length;
    }
  }
  flush();
  return parts;
}
