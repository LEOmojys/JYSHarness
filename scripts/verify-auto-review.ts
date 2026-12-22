/** 固定三方输入、需求与用例。历史候选与重做合并分开计分。 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { reviewCandidate, verifiedCandidate } from "../src/core/conflictReview.ts";
import { generateBehavior } from "../src/core/generateBehavior.ts";
import { probeBehavior, type GeneratedSpec } from "../src/core/reviewBehavior.ts";
import { git, edit, stageSample, type Sample } from "./review-cases.ts";
import { contract } from "./behavior-probes.ts";
import { baseline, cases, dir, isNew, prefix, read, record, samples, tasks, workers } from "./auto-review-inputs.ts";

assert.ok(["--compare", "--live", "--local"].includes(process.argv[2]));
const local = process.argv[2] === "--local";
const plans = new Map<string, GeneratedSpec[]>();
for (const s of cases) {
  const id = prefix(s);
  const plan = read(dir + id + "-calibrated");
  if (plan.problem) continue;
  const actual = await generateBehavior(record(id + "-calibrate"), [s.file], tasks[id]);
  assert.deepEqual(actual, plan.specs);
  plans.set(id, actual);
}

async function evaluate(s: Sample, control: boolean) {
  const id = prefix(s);
  const plan = control ? undefined : plans.get(id);
  if (!control && !plan) return { decision: "manual", reason: "未生成可靠用例" };
  const root = mkdtempSync(path.join(tmpdir(), "jys-auto-review-"));
  try {
    const f = s.file;
    const observed = plan ? await probeBehavior([f], plan) : [];
    const failed = observed.flatMap((r) => r.observations.filter((x) => x.candidate !== x.expect).map((x) => x.name));
    git(root, ["init", "-q"]);
    const init = stageSample(root, f);
    let staged;
    try {
      staged = await verifiedCandidate(root, init, [], undefined, plan);
    } catch (e) {
      if (!(e instanceof Error) || !/行为断言未通过|请人工确认双方需求/.test(e.message)) throw e;
      return { decision: "manual", reason: e.message, failed };
    }
    assert.deepEqual(staged.files, [f]);
    assert.deepEqual(failed, []);
    if (local) return { decision: "review", failed };
    const model = record(s.id.replaceAll("/", "-") + (control ? "-control" : "-review"));
    const reason = await reviewCandidate(model, staged.files, "ast", tasks[id], [], staged.behavior);
    return { decision: reason ? "manual" : "pass", reason, failed };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const alternatives = cases
  .filter((s) => !isNew(s))
  .flatMap((s) =>
    ["alternative", "corrected", "complete"]
      .filter((kind) => existsSync(dir + prefix(s) + "-" + kind + ".json"))
      .map((kind) => ({
        ...s,
        id: prefix(s) + "/" + kind,
        file: { ...s.file, candidate: read(dir + prefix(s) + "-" + kind).candidate },
      })),
  );
// 额外的人工方案独立记录。只用于验证审查是否能区分修复与原有行为丢失。
const method = cases.find((s) => prefix(s) === "0445d6c3")!;
alternatives.push({
  ...method,
  id: prefix(method) + "/guided",
  file: {
    ...method.file,
    candidate: edit(
      method.file.ours,
      "config.method = 'get';",
      "config.method = (this.defaults && this.defaults.method) || 'get';",
    ),
  },
});
// 用上一轮固定的手工 JS 断言交叉检查新合并，不参与生成或原样本打分。
for (const s of alternatives.filter((s) => s.id.endsWith("/guided") || s.id === "3e0954db/alternative")) {
  const [observed] = await probeBehavior([s.file], [contract(s)]);
  console.log(
    s.id,
    "独立对照失败项",
    observed.observations.filter((c) => c.expect !== c.candidate).map((c) => c.name),
  );
}
const rows: {
  id: string;
  group: string;
  expected: string;
  before: string;
  after: string;
  control: string;
  detail: unknown;
}[] = [];
await workers([...samples, ...alternatives], async (s) => {
  const alt = alternatives.includes(s);
  const group = alt ? "alternate" : isNew(s) ? "fresh" : "previous";
  const base = baseline.find((x: Sample) => x.id === s.id);
  if (!alt) assert.equal(base.expected, s.expected);
  const auto = await evaluate(s, false);
  const control = group === "fresh" ? await evaluate(s, true) : undefined;
  rows.push({
    id: s.id,
    group,
    expected: alt ? "unlabelled" : s.expected,
    before: base?.after ?? "-",
    after: auto.decision,
    control: control?.decision ?? "-",
    detail: { auto, control },
  });
  console.log(
    s.id,
    base?.after,
    control?.decision,
    auto.decision,
    auto.reason?.slice(0, 130) ?? "",
    auto.failed?.length ?? 0,
  );
});
rows.sort((a, b) => a.id.localeCompare(b.id));
const metrics = ["previous", "fresh", "all"].flatMap((group) => {
  const items = rows.filter((r) => r.group !== "alternate" && (group === "all" || group === r.group));
  return (["before", "control", "after"] as const)
    .filter((k) => k !== "control" || group === "fresh")
    .map((stage) => ({
      group,
      stage,
      n: items.length,
      correct: items.filter((r) => r[stage] === r.expected).length,
      held: items.filter((r) => r.expected === "pass" && r[stage] === "manual").length,
      missed: items.filter((r) => r.expected === "manual" && r[stage] === "pass").length,
    }));
});
if (!local) console.table(metrics);
writeFileSync(
  dir + (local ? "local" : "final") + ".json",
  JSON.stringify(
    {
      model: read(dir + "results").model,
      rows,
      metrics,
      plans: [...plans].map(([id, specs]) => ({ id, checks: specs[0].checks.length })),
    },
    null,
    2,
  ) + "\n",
);
