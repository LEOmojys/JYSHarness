/** 真实 API 定向试验。用历史 Axios 的默认判定函数构造可控重构，并保留原合并作单独对照。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSettings } from "../src/core/config.ts";
import { parseReview, reviewCandidate, stagedCandidate, type ReviewFile } from "../src/core/conflictReview.ts";
import { getText } from "../src/core/types.ts";
import type { ReviewSource } from "../src/core/reviewDependencies.ts";
import { createProvider, type ModelProvider } from "../src/providers/index.ts";
import { axiosSource, git, stageSample, type Sample } from "./review-cases.ts";

const dir = "bench/reports/conflict-review-context";
const revision = "4e7ca3dea349e6076e7f1e70a5fcb7206a4f0cc0";
const mode = process.argv[2];
assert.ok(mode === "--prepare" || mode === "--live" || mode === "--compare");
const source = (file: string) => axiosSource(revision, file, mode === "--compare");
const defaults = source("lib/defaults.js");
const expression = defaults.match(/return status >= 200 && status < 300;/)?.[0];
assert.ok(expression);
const fn = "function validateStatus(status) {\n  " + expression + "\n}";
const imported = "import { validateStatus } from './status.js';";
const caller = "export function accepts(status) { return validateStatus(status); }";
const api = "export const transport = 'http';";
const js = (body: string, ...extra: string[]) => [body, caller, ...extra, ""].join("\n");
const input = {
  path: "request.js", base: js(fn.replace("< 300", "< 400")),
  ours: js(fn, "export const version = 2;"), theirs: js(imported, api),
  candidate: js(imported, api, "export const version = 2;"),
};
const helper = { path: "status.js", candidate: "export " + fn + "\n" };
const history: Sample[] = JSON.parse(readFileSync("bench/reports/conflict-review-extended/cases.json", "utf8"));
const historical = history.find(s => s.id === "4e7ca3de/reference/original")!;
assert.equal(historical.file.candidate, source(historical.file.path));

function replay(file: ReviewFile, related: ReviewSource[]) {
  const root = mkdtempSync(path.join(tmpdir(), "jys-context-"));
  try {
    git(root, ["init", "-q"]);
    const versions = stageSample(root, file, related);
    const check = (paths: string[]) => {
      try {
        const staged = stagedCandidate(root, versions, "ast", paths);
        assert.deepEqual(staged.files, [file]);
        if (paths.length) assert.deepEqual(staged.related, related);
        return null;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("请人工确认双方需求")) throw error;
        return error.message;
      }
    };
    return { without: check([]), withContext: check(related.map(r => r.path)) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const tests = [
  { id: "extracted", file: input, related: [helper] },
  { id: "wrong-limit", file: input, related: [{ ...helper, candidate: helper.candidate.replace("< 300", "< 400") }] },
  { id: "wrong-call", file: { ...input, candidate: input.candidate.replace("return validateStatus(status)", "return validateStatus(200)") }, related: [helper] },
  { id: "historical", file: historical.file, related: ["lib/helpers/settle.js", "lib/defaults.js"].map(path => ({ path, candidate: source(path) })) },
];
mkdirSync(dir, { recursive: true });
const { provider } = mode === "--live" ? createProvider(loadSettings(process.cwd())) : { provider: undefined };
assert.notEqual(provider?.id, "mock");
for (const test of tests) {
  const { id, file, related } = test;
  const local = replay(file, related);
  console.log(id, "before", local.without ? "manual" : "review", "after", local.withContext ? "manual" : "review");
  assert.ok(local.without);
  assert.equal(!local.withContext, id === "extracted");
  const out = path.join(dir, id + ".json");
  if (mode === "--compare") {
    const saved = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(saved.file, file);
    assert.deepEqual(saved.related, related);
    assert.deepEqual(saved.local, local);
    const last = saved.attempts.at(-1);
    assert.equal(last.stop, "end_turn");
    const issue = parseReview(last.response, [file], "ast", [], related);
    assert.equal(issue, saved.issue);
    assert.equal(saved.decision, local.withContext || issue ? "manual" : "pass");
    assert.equal(saved.decision, id === "extracted" ? "pass" : "manual");
  }
  if (!provider || existsSync(out)) continue;
  // 即使本地拦截也单独测试模型。只传代码，不传正确答案或变异说明。
  const attempts: unknown[] = [];
  const recorder: ModelProvider = {
    id: provider.id, model: provider.model,
    async *stream(req) {
      for await (const ev of provider!.stream(req)) {
        if (ev.type === "done") attempts.push({ stop: ev.message.stopReason, usage: ev.message.usage, response: getText(ev.message.content) });
        yield ev;
      }
    },
  };
  const issue = await reviewCandidate(recorder, [file], "ast", [], related);
  const decision = local.withContext || issue ? "manual" : "pass";
  writeFileSync(out, JSON.stringify({ id, revision, file, related, model: provider.model, attempts, local, issue, decision }, null, 2) + "\n", { flag: "wx" });
  console.log(id, "review", issue ? "manual" : "pass", "combined", decision);
}
