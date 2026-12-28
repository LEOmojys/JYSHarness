import { createHash } from "node:crypto";
import type { ToolResult } from "../tools/types.ts";
import type { DelegationReport } from "./delegationReport.ts";

type Counts = { passed: number; failed: number; skipped: number };
type Run = Counts & { key: string; signature: string };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fileKey = (file: string) => hash(process.platform === "win32" ? file.toLowerCase() : file);

// Match a single foreground test invocation. A normal nonzero test exit is
// a useful observation, not a failure of the shell tool.
function testRun(command: string, result: ToolResult): Run | undefined {
  const exit = result.metadata?.exitCode;
  if (result.isError || typeof exit !== "number" || result.metadata?.jobId || result.metadata?.outcomeUnknown ||
      result.metadata?.truncated || result.metadata?.resultRef || /[;&|<>$`\r\n]/.test(command)) return;
  const node = /^node\s+--test(?:\s|$)/.test(command);
  if (!node && !/^(?:python(?:3)?\s+-m\s+)?(?:pytest|py\.test)(?:\s|$)/.test(command)) return;
  const text = result.content.replace(/\x1b\[[0-9;]*m/g, "").replace(/\r/g, "");
  let counts: Counts;
  if (node) {
    const fields = new Map([...text.matchAll(/^(?:ℹ|#) (tests|pass|fail|cancelled|skipped|todo) (\d+)[ \t]*$/gm)]
      .map(m => [m[1], Number(m[2])]));
    if (fields.size !== 6 || fields.get("cancelled") || ![...fields.values()].every(Number.isSafeInteger)) return;
    counts = { passed: fields.get("pass")!, failed: fields.get("fail")!, skipped: fields.get("skipped")! + fields.get("todo")! };
    if (counts.passed + counts.failed + counts.skipped !== fields.get("tests")) return;
  } else {
    const summary = text.trimEnd().split("\n").at(-1) ?? "";
    if (!/\bin \d+(?:\.\d+)?s\b/.test(summary) || /\b(?:errors?|xpassed|xfailed|rerun)\b/.test(summary)) return;
    const n = (name: string) => Number(new RegExp("(\\d+) " + name + "\\b").exec(summary)?.[1] ?? 0);
    counts = { passed: n("passed"), failed: n("failed"), skipped: n("skipped") };
    if (!Object.values(counts).every(Number.isSafeInteger) || (!counts.passed && !counts.failed && !counts.skipped)) return;
  }
  if ((exit === 0) !== (counts.failed === 0)) return;
  // Keep test names and actual/expected values. Strip runner timing noise only.
  const stable = text.replace(/^(?:(?:ℹ|#) duration_ms | +duration_ms: )[\d.]+$/gm, "")
    .replace(/\([\d.]+ms\)$/gm, "").replace(/\bin \d+(?:\.\d+)?s(?=\s*=*\s*$)/gm, "");
  return { ...counts, key: hash(command), signature: hash(stable) };
}

// Count matching suffixes, including alternating A/B and A/B/C states.
function cycle(history: string[]) {
  for (let period = 1; period <= 3; period++) {
    let length = period;
    while (length < history.length && history.at(-1 - length) === history.at(-1 - length + period)) length++;
    if (length >= Math.max(3, period * 2)) return length - Math.max(3, period * 2) + 1;
  }
  return 0;
}

export function contentFingerprint(file: string, text: string) {
  if (/\.json$/i.test(file) && text.length <= 16_000) {
    // Preserve duplicate keys and numeric spelling, including large integers.
    try {
      JSON.parse(text);
      text = text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, s => s.startsWith('"') ? s : "");
    } catch { /* incomplete JSON: keep the exact text */ }
  }
  return hash(text);
}

/** One query only. Retain hashes and counts, never raw source, commands or logs.
 * Count repeated failures across distinct model responses, never parallel requests. */
export class AgentProgress {
  private conflicts = new Map<string, number>();
  private rejected = new Set<string>();
  private versionConflicts = 0;
  private protectedWrites = 0;

  private files = new Map<string, string>();
  private writes: string[] = [];
  private failures: string[] = [];
  private failingCommand?: string;
  private peak = new Map<string, number>();
  private suspect = new Set<string>();
  private changed = false;
  private overflow = false;
  private run?: Run;
  private tested = false;
  private last?: Counts;
  private warnings = 0;
  private replans = 0;
  private warned = false;
  private replan = false;

  get unresolvedWrites() { return this.conflicts.size > 0 || this.rejected.size > 0; }

  conflict(file: string, kind: "version" | "sibling") {
    if (kind === "version") this.versionConflicts++;
    else this.protectedWrites++;
    this.rejected.add(fileKey(file));
  }

  commit(file: string, text: string) {
    const key = fileKey(file);
    this.conflicts.delete(key);
    this.rejected.delete(key);
    // A test run before the edit cannot describe the resulting state.
    this.run = undefined;
    if (this.overflow) return;
    if (text.length > 1_000_000 || (this.files.size >= 32 && !this.files.has(key))) {
      this.overflow = true;
      this.failures = [];
      return;
    }
    const fingerprint = contentFingerprint(file, text);
    this.files.set(key, fingerprint);
    this.changed = true;
    return fingerprint;
  }

  command(command: string, result: ToolResult) {
    const run = testRun(command.trim(), result);
    // Multiple commands in one model response are not independent retries.
    this.run = this.tested ? undefined : run;
    this.tested = true;
    if (!run || (!this.peak.has(run.key) && this.peak.size >= 32)) return;
    const executed = run.passed + run.failed;
    const best = Math.max(this.peak.get(run.key) ?? 0, executed);
    this.peak.set(run.key, best);
    if (executed < best || !executed) this.suspect.add(run.key);
    else this.suspect.delete(run.key);
    this.last = { passed: run.passed, failed: run.failed, skipped: run.skipped };
    return this.last;
  }

  finishRound(child: boolean) {
    const { run, tested, changed } = this;
    this.tested = this.changed = false;
    this.run = undefined;
    if (child && this.rejected.size) {
      let peak = 0;
      for (const id of this.rejected) {
        const count = (this.conflicts.get(id) ?? 0) + 1;
        this.conflicts.set(id, count);
        peak = Math.max(peak, count);
      }
      this.rejected.clear();
      if (peak >= 3) return { stop: true, note: "同一文件三轮写入冲突，已停止子任务。请主任务核对最新内容，安排单一写入者，避免原样重试。" };
      if (peak === 2) {
        this.replans++;
        return { note: "同一文件再次发生写入冲突。重读并保留其他任务的功能，优先局部 Edit。若仍有竞争，报告 BLOCKED 交主任务协调。" };
      }
    }
    if (this.overflow || (!changed && !tested)) return;
    const state = hash(JSON.stringify([...this.files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
    if (changed) {
      this.writes.push(state);
      if (this.writes.length > 10) this.writes.shift();
    }
    if (tested) {
      if (this.failingCommand !== run?.key) this.failures = [];
      this.failingCommand = run?.key;
      if (run?.failed && !this.suspect.has(run.key)) {
        this.failures.push(hash(run.key + state + run.signature));
        if (this.failures.length > 10) this.failures.shift();
      } else {
        this.failures = [];
        this.replan = this.warned = false;
      }
      if (run && this.suspect.has(run.key)) return { note: "执行的测试数减少或为零。核实是否删除、过滤或跳过了用例，恢复完整验收后再报告成功。" };
      if (!run?.failed) return;
      const repeated = cycle(this.failures);
      if (!repeated) this.replan = this.warned = false;
      if (repeated >= 3 && this.replan && child) {
        return { stop: true, note: "多轮重复出现相同文件状态和测试失败，提示调整策略后仍未改善。请检查需求与失败用例，保留现场，避免原样重试。" };
      }
      if (repeated >= 2 && !this.replan) {
        this.replan = true;
        this.replans++;
        return { note: "重复测试仍未改善。停止当前尝试，重新分析根因并改用其他策略。无法推进时报告阻塞原因。" };
      }
      if (repeated && !this.warned) {
        this.warned = true;
        this.warnings++;
        return { note: "文件状态和失败诊断正在重复，请检查上次修改为何无效，避免重复同一组操作。" };
      }
    }
    if (changed && !tested && cycle(this.writes) === 1 && this.warnings < 3) {
      this.warnings++;
      return { note: "文件内容多次回到之前的状态。请核对目标和输入，必要时运行针对性测试。" };
    }
  }

  report(report: DelegationReport, criteria: string[]) {
    if (!this.last && !this.warnings && !this.replans && !this.versionConflicts && !this.protectedWrites) return;
    report.progress = { warnings: this.warnings, replans: this.replans, last_test: this.last,
      version_conflicts: this.versionConflicts || undefined, protected_writes: this.protectedWrites || undefined,
      reduced_tests: this.suspect.size || undefined };
    if (!this.suspect.size) return;
    if (report.acceptance !== "failed") report.acceptance = "review";
    for (const item of criteria) {
      const command = /^command:\s*(.+)$/.exec(item)?.[1];
      if (!command || !this.suspect.has(hash(command.trim()))) continue;
      report.acceptance = "failed";
      report.verified = report.verified?.filter(v => v !== item);
      if (!report.pending.includes(item)) report.pending.push(item);
    }
  }
}
