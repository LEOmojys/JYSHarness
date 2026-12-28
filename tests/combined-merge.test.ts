import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, stageSample } from "../scripts/review-cases.ts";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { generateBehavior } from "../src/core/generateBehavior.ts";
import { BehaviorMismatch, verifiedCandidate } from "../src/core/conflictReview.ts";
import { probeBehavior, witness } from "../src/core/reviewBehavior.ts";
import { reviewCache } from "../src/core/reviewCache.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { runWorktree } from "../src/cli/worktree.ts";

const base = "module.exports = (p,v) => {\n  return p;\n};\n";
const member = "  if (v) p = p * 9 / 10;\n";
const discount = "  if (p >= 100) p -= 20;\n";
const code = (body: string) => base.replace("  return", body + "  return");
const file = { path: "price.js", base, ours: code(member), theirs: code(discount),
  candidate: code(member + discount) + "// PRIVATE_CANDIDATE\n" };
const requirements = ["会员先九折，然后按折后金额满100减20"];
const call = (args: string) => ({ name: args, run: "return String(subject(" + args + "))" });
const controls = ["80,false", "80,true", "200,false"].map(call);
const combined = ["200,true", "110,true"].map(call);
const draft = (checks = [...controls, ...combined]) => ({ text: JSON.stringify([{ path: file.path, setup: "", checks }]) });
const row = (id: number, order = "ours-first", refs = [1]) => ({ id, order, requirements: refs });
const answer = (...answers: unknown[]) => ({ text: JSON.stringify({ answers }) });
const good = answer(row(1), row(2));
const reversed = answer(row(2), row(1));
const stop = { text: '{"manual":true}' };
const root = testWorkspace("combined-test");
let sequence = 0;
function repo() {
  const dir = join(root, String(sequence++));
  mkdirSync(dir);
  git(dir, ["init", "-qb", "main"]);
  return dir;
}

test("same coincidental branch result and ambiguous triple both require independent rules before seeing a candidate", async () => {
  const provider = new MockProvider([draft(), good, reversed]);
  const plans = await generateBehavior(provider, [file], requirements);
  assert.deepEqual(plans[0].checks.map(c => c.expect), ["80", "72", "180", "160", "99"]);
  assert.deepEqual(plans[0].combinations?.map(c => c.name), ["200,true", "110,true"]);
  assert.deepEqual(plans[0].combinations?.map(c => c.reverse), ["162", "81"]);
  assert.equal(provider.requests.length, 3);
  assert.doesNotMatch(JSON.stringify(provider.requests), /PRIVATE_CANDIDATE/);
  for (const req of provider.requests.slice(1)) {
    assert.equal(req.messages.length, 1);
    assert.deepEqual(req.tools, []);
    assert.doesNotMatch(JSON.stringify(req.messages), /"expect"|160|180|PRIVATE_CANDIDATE/);
  }
  const dir = repo();
  const result = await verifiedCandidate(dir, stageSample(dir, file), [], undefined, plans);
  assert.equal(witness(result.behavior[0], "ours", "80,true"), true);
  assert.equal(witness(result.behavior[0], "theirs", "200,false"), true);
  assert.equal(witness(result.behavior[0], "ours", "110,true"), false);
  for (const candidate of [code(discount + member), code(member + discount.replace("100", "95")), code(member)]) {
    const changed = repo();
    const versions = stageSample(changed, { ...file, candidate });
    await assert.rejects(verifiedCandidate(changed, versions, [], undefined, plans),
      e => e instanceof Error && !(e instanceof BehaviorMismatch) && /停止自动修复/.test(e.message));
  }
  const obsolete = structuredClone(plans);
  delete obsolete[0].combinations;
  const oldDir = repo();
  await assert.rejects(verifiedCandidate(oldDir, stageSample(oldDir, file), [], undefined, obsolete), /缺少独立组合预期/);
});

test("disputed, duplicate, missing, truncated, invalid and ungrounded answers never cause a new draft", async () => {
  for (const bad of [stop, answer(row(1, "theirs-first"), row(2)), answer(row(1), row(1)),
    answer(row(1)), answer(row(1, "ours-first", [3]), row(2)),
    answer(row(1, "ours-first", [2]), row(2)), { ...good, stopReason: "max_tokens" as const },
    answer({ id: 1, expect: "160", requirements: [1] }, row(2)),
    { toolCalls: [{ name: "Write", input: {} }] }, { text: "invalid" }]) {
    const provider = new MockProvider([draft(), good, bad, draft(controls)]);
    await assert.rejects(generateBehavior(provider, [file], [...requirements, "other"]), /组合预期/);
    assert.equal(provider.requests.length, 3);
  }
  await assert.rejects(generateBehavior(new MockProvider([draft()]), [file]), /缺少原始需求/);
  await assert.rejects(generateBehavior(new MockProvider([draft(controls), draft(controls)]), [file], requirements), /操作顺序/);
});

test("an explicit compound probe cannot serve as sole proof for one branch or be discarded", async () => {
  const marked = { ...call("80,true"), combined: true };
  const provider = new MockProvider([draft([controls[0], controls[2], marked]), draft([controls[0], controls[2], marked])]);
  await assert.rejects(generateBehavior(provider, [file], requirements), /区分 ours/);
  const stable = { ...call("50,false"), combined: true };
  await assert.rejects(generateBehavior(new MockProvider([draft([...controls, stable])]), [file], requirements), /不能区分/);
});

test("missing independent coverage is filled only by a real boolean control, unchanged frozen results are replayed", async () => {
  const provider = new MockProvider([draft([controls[0], controls[2], ...combined]), good, reversed]);
  const plan = await generateBehavior(provider, [file], requirements);
  const [report] = await probeBehavior([file], plan);
  assert.ok(witness(report, "ours"));
  assert.equal(report.observations.find(r => r.name.startsWith("布尔对照"))?.expect, "72");
  assert.ok(report.observations.every(r => r.expect === r.candidate));
});

test("cached drafts must repeat independent derivations, a new disagreement stops before worker execution", async () => {
  const cache = reviewCache(repo(), "exact", {});
  const provider = new MockProvider([draft(), good, reversed, good, stop, draft()]);
  await generateBehavior(provider, [file], requirements, cache);
  await assert.rejects(generateBehavior(provider, [file], requirements, cache), /组合预期/);
  assert.equal(provider.requests.length, 5);
});

test("one-sided input that crosses the other branch's cap is automatically reclassified even without combined flag", async () => {
  const shipping = { ...file, ours: code("  if (v) p += 12;\n"), theirs: code("  if (p > 50) p = 50;\n") };
  const checks = ["10,false", "10,true", "60,false", "40,true"].map(call);
  for (const order of ["ours-first", "theirs-first"]) {
    const result = answer(row(1, order));
    const provider = new MockProvider([draft(checks), result, result]);
    const [plan] = await generateBehavior(provider, [shipping], [order === "ours-first" ? "先加收再封顶" : "先封顶再加收"]);
    assert.equal(plan.checks.at(-1)?.expect, order === "ours-first" ? "50" : "52");
    assert.equal(plan.combinations?.[0].reverse, order === "ours-first" ? "52" : "50");
  }
  const boundary = { ...call("38,true"), combined: true };
  const weak = new MockProvider([draft([...checks.slice(0, 3), boundary])]);
  await assert.rejects(generateBehavior(weak, [shipping], ["先加收再封顶"]), /无法区分正反顺序/);
  assert.equal(weak.requests.length, 1);
});

test("non-numeric compound output needs matching independent values, with no guessed arithmetic", async () => {
  const src = (suffix: string) => "module.exports = (a,b) => 'start'" + suffix;
  const pair = { path: file.path, base: src(""), ours: src("+(a?'A':'')"), theirs: src("+(b?'B':'')") };
  const inputs = ["false,false", "true,false", "false,true", "true,true"].map(call);
  const expected = answer({ id: 1, expect: "startAB", requirements: [1] });
  const provider = new MockProvider([draft(inputs), expected, expected]);
  const [plan] = await generateBehavior(provider, [pair], ["按开关先追加A再追加B"]);
  assert.equal(plan.checks.at(-1)?.expect, "startAB");
  assert.equal(plan.combinations?.[0].order, undefined);
  const disagree = new MockProvider([draft(inputs), expected, answer({ id: 1, expect: "startBA", requirements: [1] })]);
  await assert.rejects(generateBehavior(disagree, [pair], ["按开关先追加A再追加B"]), /依据不一致/);
});

test("static dependency intersection retains a joint exclusion without guessing a new minimum or authorizing repair", async () => {
  const source = (dep: string) => "setup(install_requires=['lib>=" + dep + "'])";
  const versions = { path: "setup.py", base: source("1"), ours: source("2"),
    theirs: source("3").replace("']", "', 'extra>=2']") };
  const checks = ["lib:1", "lib:2", "lib:3", "extra:2"].map(v => ({ name: v, run: "accepts:" + v }));
  // An independent change on ours is needed as well as the common exclusion.
  versions.ours = versions.ours.replace("']", "', 'tools>=2']");
  checks.push({ name: "tools:2", run: "accepts:tools:2" });
  const provider = new MockProvider([{ text: JSON.stringify([{ path: versions.path, setup: "", checks }]) }]);
  const plans = await generateBehavior(provider, [versions], ["retain both dependency limits"]);
  assert.equal(provider.requests.length, 1);
  assert.equal(plans[0].checks[0].expect, "false");
  const dir = repo();
  const revision = stageSample(dir, { ...versions, candidate: "setup(install_requires=['lib>=1','extra>=2','tools>=2'])" });
  await assert.rejects(verifiedCandidate(dir, revision, [], undefined, plans), /双方均排除/);
});

for (const fault of ["wrong candidate", "both reviewers wrong", "disagreement"]) {
  test("real git rollback without repair when " + fault, async t => {
    const dir = repo();
    const run = (...args: string[]) => git(dir, args).trim();
    run("config", "user.name", "tester");
    run("config", "user.email", "test@example.com");
    mkdirSync(join(dir, ".jysharness"));
    writeFileSync(join(dir, ".jysharness", "settings.json"), '{"provider":"mock"}');
    const commit = (source: string) => {
      writeFileSync(join(dir, file.path), source);
      run("add", ".");
      run("commit", "-qm", "change");
    };
    commit(base);
    run("checkout", "-qb", "discount");
    commit(file.theirs);
    run("checkout", "-q", "main");
    commit(file.ours);
    const head = run("rev-parse", "HEAD");
    const wrong = answer(row(1, "theirs-first"), row(2, "theirs-first"));
    const provider = new MockProvider([draft(), fault === "both reviewers wrong" ? wrong : good,
      fault === "wrong candidate" ? good : wrong,
      { toolCalls: [{ name: "Read", input: { file_path: file.path } }] },
      { toolCalls: [{ name: "Write", input: { file_path: file.path,
        content: fault === "wrong candidate" ? code(discount + member) : file.candidate } }] },
      { text: "done" }]);
    t.mock.method(MockProvider.prototype, "stream", provider.stream.bind(provider));
    const errors = t.mock.method(console, "error", () => {});
    assert.equal(await runWorktree(["merge", "discount", "--resolve-with-agent", "--auto-behavior", "--force-merge",
      "--verify", "git diff --cached --check", "--requirement", requirements[0], "--repair-attempts", "3"], dir), 1);
    assert.match(JSON.stringify(errors.mock.calls.map(c => c.arguments)), fault === "disagreement" ? /依据不一致/ : /停止自动修复/);
    assert.equal(provider.requests.length, fault === "disagreement" ? 3 : 6);
    assert.equal(run("rev-parse", "HEAD"), head);
    assert.equal(run("status", "--porcelain"), "");
    assert.ok(!existsSync(join(dir, ".git", "MERGE_HEAD")));
  });
}
