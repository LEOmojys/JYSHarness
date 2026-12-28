/** Opt-in billable test. Temporary Git histories only. The merged JS runs only in QuickJS. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadSettings } from "../src/core/config.ts";
import { createProvider, type ModelProvider, type ModelRequest } from "../src/providers/index.ts";
import { runWorktree } from "../src/cli/worktree.ts";
import { probeBehavior } from "../src/core/reviewBehavior.ts";
import { git } from "./review-cases.ts";
import { testWorkspace } from "./testWorkspace.ts";

assert.equal(process.argv[2], "--live", "Billable: node scripts/verify-combined-merge.ts --live [discount|shipping]");
const scenarios = [
  {
    id: "discount", signature: "amount, vip", variable: "amount",
    ours: "if (vip) amount = amount * 9 / 10;", theirs: "if (amount >= 100) amount -= 20;",
    requirement: "会员先将金额乘9除10打九折，然后所有用户按折后金额满100减20一次，否则不减。覆盖会员200、110以及普通用户临界值。输入为整数元，不额外取整。",
    inputs: [[80, false, 80], [80, true, 72], [100, false, 80], [200, true, 160],
      [110, true, 99], [120, true, 88], [99, false, 99], [350, true, 295]],
  },
  {
    id: "shipping", signature: "fee, remote", variable: "fee",
    ours: "if (remote) fee += 12;", theirs: "if (fee > 50) fee = 50;",
    requirement: "配送费先按偏远区域 remote 加收12元，再对总费用执行50元封顶，普通区域只封顶。覆盖偏远区域40、55元及普通区域的边界。",
    inputs: [[10, false, 10], [10, true, 22], [51, false, 50], [40, true, 50],
      [55, true, 50], [38, true, 50], [39, true, 50], [26, true, 38]],
  },
] as const;
const samples = scenarios.filter(s => !process.argv[3] || process.argv[3] === s.id);
assert.ok(samples.length);
for (const s of samples) {
  const tmp = testWorkspace("combined-merge");
  const root = path.join(tmp, "main");
  mkdirSync(root);
  const { provider, model } = createProvider({ settings: loadSettings(root).settings });
  assert.notEqual(provider.id, "mock");
  const file = "calculate.js";
  const run = (...args: string[]) => git(root, args).trim();
  run("init", "-q", "-b", "main");
  run("config", "user.name", "Test");
  run("config", "user.email", "test@example.com");
  run("config", "core.autocrlf", "false");
  const source = (...body: string[]) => ["module.exports = function calculate(" + s.signature + ") {",
    ...body.map(line => "  " + line), "  return " + s.variable + ";", "};", ""].join("\n");
  function commit(text: string) {
    writeFileSync(path.join(root, file), text);
    run("add", file);
    run("commit", "-qm", "change");
  }
  commit(source());
  run("checkout", "-qb", "incoming");
  commit(source(s.theirs));
  run("checkout", "-q", "main");
  commit(source(s.ours));
  run("worktree", "add", "-q", path.join(tmp, "incoming"), "incoming");
  const parents = run("rev-parse", "main") + " " + run("rev-parse", "incoming");
  const phases: string[] = [];
  let tokens = 0;
  const prototype = Object.getPrototypeOf(provider) as ModelProvider;
  const original = prototype.stream;
  prototype.stream = async function* (req: ModelRequest) {
    assert.ok(phases.length < 14, "live request limit");
    phases.push(req.tools.length ? "edit" : req.system.includes("独立核对组合行为") ? "derive" :
      req.system.includes("独立审查 Git") ? "review" : "draft");
    for await (const ev of original.call(this, { ...req, signal: AbortSignal.any([
      AbortSignal.timeout(90000), ...(req.signal ? [req.signal] : []),
    ]) })) {
      if (ev.type === "done" && ev.message.usage) {
        const u = ev.message.usage;
        tokens += u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheCreationTokens ?? 0);
      }
      yield ev;
    }
  };
  const started = performance.now();
  let result: number;
  try {
    result = await runWorktree(["merge", "incoming", "--resolve-with-agent", "--auto-behavior", "--verify",
      "git diff --cached --check", "--requirement", s.requirement, "--repair-attempts", "1"], root);
  } finally {
    prototype.stream = original;
    console.log({ scenario: s.id, model, phases, tokens, ms: Math.round(performance.now() - started) });
  }
  assert.equal(existsSync(path.join(root, ".git/MERGE_HEAD")), false);
  assert.equal(run("status", "--porcelain"), "");
  assert.equal(result, 0);
  assert.equal(run("show", "-s", "--format=%P", "HEAD"), parents);
  assert.equal(phases.filter(p => p === "derive").length, 2);
  assert.equal(phases.at(-1), "review");
  const candidate = readFileSync(path.join(root, file), "utf8");
  const checks = s.inputs.map(([n, flag, value]) => ({
    name: n + "-" + flag, run: "return String(subject(" + n + "," + flag + "))", expect: String(value),
  }));
  const [report] = await probeBehavior([{ path: file, base: source(), ours: source(s.ours),
    theirs: source(s.theirs), candidate }], [{ path: file, setup: "", policy: s.requirement, checks }]);
  assert.deepEqual(report.observations.map(r => r.candidate), checks.map(c => c.expect));
  const [reversed] = await probeBehavior([{ path: file, base: source(), ours: source(s.ours),
    theirs: source(s.theirs), candidate: source(s.theirs, s.ours) }], [{ path: file, setup: "", policy: s.requirement, checks }]);
  const killed = reversed.observations.filter(r => r.candidate !== r.expect).length;
  assert.ok(killed > 0);
  console.log({ heldOutPassed: checks.length, reversedOrderFailures: killed });
}
