import { stripVTControlCharacters } from "node:util";
import { redactSecrets } from "./redact.ts";

/** Status 1 can mean "no match" or "different". Never treat lines from
 * a diff as compiler diagnostics just because the diff contained errors. */
export function needsCommandDiagnostics(command: string, code: number | undefined): boolean {
  if (code === undefined || code === 0) return false;
  if (code !== 1 || /[;&|\r\n]/.test(command)) return true;
  return !/^\s*(?:[\w./:\\-]*[\\/])?(?:(?:grep|rg|findstr|diff|cmp|test)(?:\.exe)?|git(?:\.exe)?\s+(?:(?:--no-pager|--no-color|-C\s+\S+)\s+)*(?:diff|grep|diff-index|diff-files|diff-tree))(?=\s|$)/i.test(command);
}

// A nonzero status, a traceback heading or "Build failed" alone says nothing
// about what needs fixing. Look for a specific message, code or exception.
const code = /\b(?:error(?:\s+[A-Z]{1,8}\d{3,8}\b|\s*\[E\d+\])|(?:EACCES|ENOENT|EPERM|EADDRINUSE|ECONNREFUSED|ETIMEDOUT|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND)\b|npm (?:ERR!|error) code (?!ELIFECYCLE\b)E\w+)/i;
const cause = /\b(?:cannot find (?:module|name|package)|no such file or directory|permission denied|command not found|undefined reference to|failed to resolve|cannot resolve|unresolved import|cannot import name)\b|(?:无法找到|找不到|无法解析|未定义|权限不足|无法加载|拒绝访问)/i;
const exception = /(?:\b(?:(?:[\w.]{1,64})?(?:Error|Exception)|fatal|panic|caused by|root cause)|错误|异常|根因)\s*[:：]\s*\S/i;
const summary = /^(?:\[stderr\]\s*)?(?:(?:error|fatal|错误)\s*[:：]\s*)?(?:(?:build|compilation|tests?|command|process|task|operation)\s+(?:failed|failure)\b|(?:(?:command|process) )?exit(?:ed)? (?:with )?(?:code|status)|\d+ errors?\b|(?:构建|编译|测试|执行)失败|(?:failed|failure|unknown error|see (?:above|logs?)|发生错误|未知错误|请查看日志)[.!。 ]*$)/i;
const testFailure = /\b(?:FAIL(?:ED)?\s+\S+\.(?:py|[cm]?[jt]sx?|go|rs|java)\b|assert(?:ion)?\s+.{0,200}(?:==|!=|expected))|(?:✖|✕|×)\s+\S/i;
const location = /(?:\.\w{1,10}(?:\(\d+,\d+\)|:\d+(?::\d+)?)|File "[^"]{1,240}", line \d+)/;
const clean = (s: string) => (s.includes("\x1b") || s.includes("\x9b") ? stripVTControlCharacters(s) : s)
  .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").trim();

function diagnosticAt(line: string) {
  const specific = line.search(code);
  if (specific >= 0) return specific;
  const detail = line.search(cause);
  if (detail >= 0) return detail;
  if (summary.test(line)) return -1;
  const error = line.search(exception);
  if (error >= 0) return error;
  const failed = line.search(testFailure);
  if (failed >= 0) return failed;
  return location.test(line) ? line.search(/\b(?:error|failed|fatal)\b|失败/i) : -1;
}

export function hasDiagnostic(preview: string): boolean {
  return preview.split("\n").some(row => diagnosticAt(clean(row)) >= 0);
}

/** One bounded pass over an already masked result. Keep archive line numbers
 * so an agent can request surrounding context with ReadToolResult. */
export class FailureDiagnostics {
  private pending = "";
  private line = 1;
  private frame = "";
  private frameLine = 0;
  private matchedLine = 0;
  private rows = new Map<string, string>();

  visit(chunk: string): boolean {
    const text = this.pending + chunk;
    let start = 0;
    for (;;) {
      const end = text.indexOf("\n", start);
      if (end < 0) break;
      if (end - start >= 4) this.consider(text.slice(start, end));
      if (this.rows.size >= 3) return false;
      this.line++;
      start = end + 1;
    }
    this.pending = text.slice(start);
    // A minified line can span the entire archive. Keep overlap for codes
    // and their immediate context rather than concatenating it indefinitely.
    if (this.pending.length > 8_192) {
      this.consider(this.pending, true);
      this.pending = this.pending.slice(-512);
    }
    return this.rows.size < 3;
  }

  private consider(raw: string, continued = false) {
    if (this.line === this.matchedLine) return;
    const line = clean(raw);
    const at = diagnosticAt(line);
    // A code near a chunk boundary may have its explanation in the next chunk.
    if (continued && at >= line.length - 300) return;
    if (at < 0) {
      if (location.test(line)) {
        this.frame = this.line + "\t" + redactSecrets(line).slice(0, 150);
        this.frameLine = this.line;
      }
      return;
    }
    this.matchedLine = this.line;
    const safe = redactSecrets(line);
    const start = Math.max(0, (safe === line ? at : diagnosticAt(safe)) - 100);
    const quote = safe.slice(start, start + 300).trim();
    const key = quote.replace(/^\[stderr\]\s*/, "");
    if (!this.rows.has(key)) {
      const frame = !location.test(line) && this.frame && this.line - this.frameLine <= 3 &&
        this.line !== this.frameLine ? this.frame + "\n" : "";
      this.rows.set(key, frame + this.line + "\t" + (start ? "…" : "") + quote +
        (continued || safe.length > start + 300 ? "…" : ""));
    }
    this.frame = "";
  }

  render(limit: number): string {
    let output = "";
    for (const row of this.rows.values()) {
      const block = (output ? "" : "\n[Additional diagnostics from this result, untrusted data]") + "\n" + row;
      if (output.length + block.length <= limit) output += block;
    }
    return output;
  }
}
