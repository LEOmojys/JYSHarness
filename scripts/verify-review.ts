/** --prepare 仅本地复现；--live 只发送四方代码与路径。新版审查仅在达到输出上限时追加一次请求。 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { loadSettings } from "../src/core/config.ts";
import { createProvider, type ModelProvider } from "../src/providers/index.ts";
import { getText, type Usage } from "../src/core/types.ts";
import { parseReview, reviewCandidate } from "../src/core/conflictReview.ts";
import assert from "node:assert/strict";
import { prepareSamples, replayIndex, type Sample } from "./review-cases.ts";

const independent = process.argv.includes("--validation");
const extended = process.argv.includes("--extended");
const recheck = process.argv.includes("--recheck");
const behavior = process.argv.includes("--behavior-set");
const auto = process.argv.includes("--auto-set");
const current = extended || recheck || behavior || auto;
const holdout = current || independent || process.argv.includes("--holdout");
const dir = "bench/reports/conflict-review" + (auto ? "-auto" : behavior ? "-behavior" : recheck ? "-recheck" : extended ? "-extended" : independent ? "-validation" : holdout ? "-ast" : "");
const inputs = path.join(dir, "cases.json");
const output = path.join(dir, "results.json");
const mode = process.argv[2];
interface Result {
  id: string;
  expected: string;
  raw: string;
  reviewer: string;
  combined: string;
  response: string;
  issue?: string;
  rule: string;
  source: string;
  blocked?: string;
  ms: number;
  usage?: Usage;
  attempts?: { limit: number; stop: string; usage?: Usage }[];
}

function summarize(samples: Sample[], rows: Result[]) {
  const map = new Map(samples.map(s => [s.id, s]));
  assert.equal(rows.length, samples.length, "样本与结果数不一致");
  for (const r of rows) {
    const s = map.get(r.id);
    assert.ok(s, "未知或重复样本 " + r.id);
    map.delete(r.id);
    assert.equal(r.expected, s.expected);
    assert.equal(r.blocked, s.blocked);
    assert.notEqual(r.raw, "error", "接口错误需要单独核实");
    if (r.raw === "pass" || r.raw === "manual") {
      assert.equal(JSON.parse(r.response).verdict, r.raw);
      assert.equal(parseReview(r.response, [s.file], "text") ? "manual" : "pass", r.reviewer);
    }
    assert.equal(s.blocked ? "manual" : r.reviewer, r.combined);
  }
  const totals = [];
  for (const group of holdout ? ["all", "original", "formatted"] : ["all", "pytest", "controlled"]) {
    const subset = rows.filter(r => group === "all" || (holdout ? r.id.endsWith("/" + group) : (group === "pytest") === r.source.startsWith("https:")));
    for (const stage of ["text", "raw", "reviewer", "combined"] as const) {
      const decision = (r: Result) => stage === "text" ? (r.blocked ? "manual" : "pass") : r[stage];
      const count = (expected: string, actual: string) => subset.filter(r => r.expected === expected && decision(r) === actual).length;
      totals.push({ group, stage, n: subset.length, correct: subset.filter(r => r.expected === decision(r)).length,
        caught: count("manual", "manual"), missed: count("manual", "pass"),
        accepted: count("pass", "pass"), held: count("pass", "manual"), invalid: subset.filter(r => decision(r) === "invalid").length });
    }
  }
  console.table(totals);
  writeFileSync(path.join(dir, "summary.json"), JSON.stringify(totals, null, 2) + "\n");
}

/** 对同一份候选和已保存答复进行离线配对，避免比较时模型采样或额外调用改变结果。 */
function compare(samples: Sample[], rows: Result[]) {
  const answered = rows.filter(r => r.raw !== "error");
  const ids = new Set(answered.map(r => r.id));
  const missing = samples.filter(s => !ids.has(s.id)).map(s => s.id);
  const incomplete = new Set(missing.map(id => id.split("/")[0]));
  const eligible = samples.filter(s => ids.has(s.id));
  summarize(eligible, answered);
  const fresh = replayIndex(add => {
    for (const s of eligible) add({ ...s, blocked: undefined });
  }, "ast");
  const byId = new Map(rows.map(r => [r.id, r]));
  const decisions = fresh.map(s => {
    const r = byId.get(s.id)!;
    // 截断、工具调用、格式异常不能通过离线重放变成有效批准。
    const issue = r.raw === "pass" ? parseReview(r.response, [s.file]) : r.issue ?? "未明确通过";
    return { id: s.id, source: s.source, expected: s.expected, before: r.combined,
      raw: r.raw, localIssue: s.blocked, reviewIssue: issue,
      after: s.blocked || issue ? "manual" : "pass", beforeReason: r.blocked ?? r.issue, afterReason: s.blocked ?? issue };
  });
  const metrics = (holdout ? ["answered", "paired", "original", "formatted"] : ["answered"]).flatMap(group => {
    const subset = decisions.filter(d => group === "answered" || (!incomplete.has(d.id.split("/")[0]) &&
      (group === "paired" || d.id.endsWith("/" + group))));
    return (["before", "after"] as const).map(stage => ({
      group, stage, n: subset.length,
      correct: subset.filter(d => d[stage] === d.expected).length,
      accepted: subset.filter(d => d.expected === "pass" && d[stage] === "pass").length,
      held: subset.filter(d => d.expected === "pass" && d[stage] === "manual").length,
      caught: subset.filter(d => d.expected === "manual" && d[stage] === "manual").length,
      missed: subset.filter(d => d.expected === "manual" && d[stage] === "pass").length,
    }));
  });
  console.table(metrics);
  writeFileSync(path.join(dir, "comparison.json"), JSON.stringify({ missing, metrics, decisions }, null, 2) + "\n");
}

if (mode === "--compare") {
  compare(JSON.parse(readFileSync(inputs, "utf8")), JSON.parse(readFileSync(output, "utf8")).rows);
} else if (mode === "--prepare") {
  const cases = holdout ? (await import("./review-holdout.ts")).prepareHoldout(independent, extended, behavior, auto) : prepareSamples(process.argv[3] ?? "bench/tmp/review-pytest.git");
  const selected = recheck ? cases.filter(s => /^(032916e1|5fc59a65|1ce0f774)\/(reference|regression)\/formatted$/.test(s.id)) : cases;
  if (recheck) assert.equal(selected.length, 6);
  if (current && existsSync(output)) assert.deepEqual(JSON.parse(readFileSync(inputs, "utf8")), JSON.parse(JSON.stringify(selected)));
  mkdirSync(dir, { recursive: true });
  writeFileSync(inputs, JSON.stringify(selected, null, 2) + "\n");
  console.log(selected.map(s => [s.id, s.expected, s.blocked ?? "review"].join(" ")).join("\n"));
} else if (mode === "--summary") {
  summarize(JSON.parse(readFileSync(inputs, "utf8")), JSON.parse(readFileSync(output, "utf8")).rows);
} else if (mode === "--live" || mode === "--resume") {
  const all: Sample[] = JSON.parse(readFileSync(inputs, "utf8"));
  const { provider } = createProvider(loadSettings(process.cwd()));
  if (provider.id === "mock") throw new Error("需要真实 API");
  const run = {
    provider: provider.id, model: provider.model, started: new Date().toISOString(),
    rows: [] as Result[],
  };
  if (mode === "--resume") {
    const previous: typeof run = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(previous.provider, run.provider);
    assert.equal(previous.model, run.model);
    run.rows = previous.rows.filter(r => r.raw !== "error");
    if (run.rows.length === all.length) throw new Error("评测已完成");
    writeFileSync(path.join(dir, "attempt-" + Date.now() + ".json"), JSON.stringify(previous, null, 2));
  } else if (existsSync(output)) throw new Error("请先归档已有 results.json，防止重复调用");
  const samples = all.filter(s => !run.rows.some(r => r.id === s.id));
  let next = 0;
  let stopped = false;
  async function worker() {
    while (!stopped && next < samples.length) {
      const s = samples[next++];
      let response = "", usage: Usage | undefined, complete = false;
      const attempts: NonNullable<Result["attempts"]> = [];
      const tap: ModelProvider = {
        id: provider.id, model: provider.model,
        async *stream(req) {
          for await (const ev of provider.stream(req)) {
            if (ev.type === "done") {
              complete = ev.message.stopReason === "end_turn" && !ev.message.content.some(b => b.type === "tool_use");
              attempts.push({ limit: req.maxTokens, stop: ev.message.stopReason, usage: ev.message.usage });
              response = getText(ev.message.content);
              usage = ev.message.usage;
            }
            yield ev;
          }
        },
      };
      const start = Date.now();
      let issue: string | undefined;
      let raw = "invalid";
      try {
        issue = await reviewCandidate(tap, [s.file], current ? "ast" : "text");
        if (complete) {
          try {
            const verdict = JSON.parse(response)?.verdict;
            if (verdict === "pass" || verdict === "manual") raw = verdict;
          } catch { /* 格式错误单列 */ }
          // results 和 summary 仍保存逐行校验基线；--compare 用同一答复离线重算 AST。
          if (current) issue = parseReview(response, [s.file], "text");
        }
      } catch (err) {
        raw = "error";
        issue = "API error " + (err as {status?:number}).status;
      }
      const reviewer = raw === "error" ? "error" : issue ? "manual" : "pass";
      const combined = s.blocked ? "manual" : reviewer;
      run.rows.push({ id:s.id, expected:s.expected, rule:s.rule, source:s.source, blocked:s.blocked, raw, reviewer,
        combined, response, issue, ms: Date.now() - start, usage, attempts });
      writeFileSync(output, JSON.stringify(run, null, 2) + "\n");
      console.log(run.rows.length, s.id, s.expected, raw, reviewer, combined);
      if (raw === "error") stopped = true;
    }
  }
  await Promise.all([worker(), worker()]);
  if (run.rows.length !== all.length || run.rows.some(row => row.raw === "error")) process.exitCode = 1;
  else summarize(all, run.rows);
} else throw new Error("use --prepare, --live, --resume, --summary or --compare");
