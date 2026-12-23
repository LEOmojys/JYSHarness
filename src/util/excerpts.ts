/** Only a trailing lookup hint belongs to the result being compacted. */
export function lookupHint(content: string): string {
  return content.match(/\n\[ReadToolResult result_id=result_[a-f0-9]{32}(?:_partial)? lines=\d+ chars=\d+(?: PARTIAL)?\]$/)?.[0] ?? "";
}

/** Select evidence before removing the middle of a long, already masked result.
 * Keep matches bounded even when an entire compiler log is one long line. */
const diagnostic = /\b(?:error|fatal|traceback|exception|assertion(?:error)?|fail(?:ed)?|failure|panic|root[-_ ]cause|exit_code=[1-9]\d*)\b|失败|异常|错误(?!率)|根因|断言/gi;
const identifier = /\b(?:[A-Za-z][a-zA-Z0-9]{0,23}[-_.]){1,5}[A-Za-z0-9]{0,32}\d[A-Za-z0-9]{0,20}\b|\b[A-Z]{2,10}\d{3,10}\b/g;
const constraint = /必须|禁止|不能|不要|改为|更正|撤销|替换|上限|下限|校验|版本|编号|标签|\b(?:must|never|instead|replac(?:e|ed)|rollback|checksum|release|version|threshold|limit)\b/gi;

export interface Excerpt {
  at: number;
  key: string;
  quote: string;
  priority: number;
}

/** Prefer a complete nearby clause to a bare ID. Preserve order for changes. */
export function evidence(text: string, includeConstraints = false, limit = 12): Excerpt[] {
  const found: Excerpt[] = [];
  for (const [priority, pattern] of [diagnostic, identifier, ...(includeConstraints ? [constraint] : [])].entries()) {
    const recent: Excerpt[] = [];
    let end = -1;
    for (const match of text.matchAll(pattern)) {
      const at = match.index;
      if (at < end) continue;
      const left = text.slice(Math.max(0, at - 60), at).split(/[\n。！？]/).at(-1)!;
      const right = text.slice(at + match[0].length, at + match[0].length + 90).split(/[\n。！？]/, 1)[0]!;
      const quote = (left + match[0] + right).trim();
      end = at + match[0].length + right.length;
      recent.push({ at, key: match[0], quote, priority });
      if (recent.length > limit) recent.splice(Math.floor(limit / 2), 1);
    }
    found.push(...recent);
  }
  return found;
}

export function diagnostics(text: string, maxChars: number): string {
  if (maxChars < 40) return "";
  const selected: Excerpt[] = [];
  let remaining = maxChars;
  const matches = evidence(text);
  for (const item of matches.sort((a, b) => a.priority - b.priority || b.at - a.at)) {
    if (selected.some(e => e.quote.includes(item.key))) continue;
    const quote = item.quote.length <= remaining ? item.quote : item.key;
    if (quote.length + 1 > remaining) continue;
    selected.push({ ...item, quote });
    remaining -= quote.length + 1;
  }
  return selected.sort((a,b) => a.at - b.at).map(e => e.quote + "\n").join("");
}
