import assert from "node:assert/strict";
import test from "node:test";
import { generateBehavior } from "../src/core/generateBehavior.ts";
import { probeBehavior } from "../src/core/reviewBehavior.ts";
import { MockProvider } from "../src/providers/mock.ts";

const versions = {
  path: "test.js",
  base: "module.exports = x => x",
  ours: "module.exports = x => Math.max(x,0)",
  theirs: "module.exports = x => Math.min(x,100)",
  candidate: "never_send_this",
};
const checks = [-4, 19, 110].map((n) => ({ name: String(n), run: "return String(subject(" + n + "))" }));
const valid = { path: versions.path, setup: "", checks };
const answer = (data: unknown) => ({ text: JSON.stringify([data]) });

test("automatic cases derive expected outputs from clean three-way inputs before seeing any candidate", async () => {
  const model = new MockProvider([answer(valid)]);
  const [spec] = await generateBehavior(model, [versions], ["minimum", "maximum"]);
  const req = model.requests[0];
  assert.deepEqual(req.tools, []);
  assert.ok(!JSON.stringify(req).includes("never_send_this"));
  assert.deepEqual(
    spec.checks.map((c) => c.expect),
    ["0", "19", "100"],
  );
  const [bad] = await probeBehavior([{ ...versions, candidate: versions.theirs }], [spec]);
  assert.notEqual(bad.observations[0].candidate, bad.observations[0].expect);
});

test("invalid cases are repaired once against the parents only, never using a candidate or its label", async () => {
  const model = new MockProvider([answer({ ...valid, checks: checks.slice(0, 2) }), answer(valid)]);
  const specs = await generateBehavior(model, [versions]);
  assert.equal(specs[0].checks.length, 3);
  assert.equal(model.requests.length, 2);
  assert.ok(!JSON.stringify(model.requests).includes("never_send_this"));
  assert.equal(model.requests[0].signal, model.requests[1].signal);
  const retry = new MockProvider([{ ...answer(valid), stopReason: "max_tokens" }, answer(valid)]);
  await generateBehavior(retry, [versions]);
  assert.equal(retry.requests.length, 2);
  const tool = new MockProvider([{ toolCalls: [{ name: "Read", input: {} }] }, answer(valid)]);
  await assert.rejects(generateBehavior(tool, [versions]), /未完整/);
  assert.equal(tool.requests.length, 1);
});

test("generation refuses unsupported files, missing sides, arbitrary policies and constant answers", async () => {
  const empty = new MockProvider([]);
  for (const file of [
    { ...versions, path: "other.py" },
    { ...versions, base: null },
  ]) {
    await assert.rejects(generateBehavior(empty, [file]), /仅支持/);
  }
  assert.equal(empty.requests.length, 0);
  for (const invalid of [
    { ...valid, policy: "allow" },
    { ...valid, path: "other.js" },
    { ...valid, checks: checks.map((c) => ({ ...c, expect: "1" })) },
    { ...valid, checks: checks.slice(1) },
    { ...valid, checks: checks.map((c) => ({ ...c, run: "return 'always'" })) },
    { ...valid, checks: checks.filter((c) => c.name !== "19") },
  ]) {
    const model = new MockProvider([answer(invalid), answer(invalid), answer(valid)]);
    await assert.rejects(generateBehavior(model, [versions]), /三方校验/);
    assert.equal(model.requests.length, 2);
  }
});

test("ambiguous observations without requirements stop immediately instead of disappearing on draft retry", async () => {
  const mixed = { ...valid, checks: [...checks, { name: "both", run: "return JSON.stringify([subject(-2),subject(150)])" }] };
  const model = new MockProvider([answer(mixed), answer(valid)]);
  await assert.rejects(generateBehavior(model, [versions]), /三方校验.*缺少原始需求/);
  assert.equal(model.requests.length, 1);
});

test("generated constructor option checks include a default control against constant overrides", async () => {
  const make = (expr: string) => "module.exports=class {constructor(opts){this.v=" + expr + "}}";
  const file = { path: "config.cjs", base: make("'a'"), ours: make("opts.low?'low':'a'"), theirs: make("opts.v||'a'") };
  const runs = ["{v:'b'}", "{low:true}", "{n:4}"].map((opt) => ({
    name: opt,
    run: "return new subject(" + opt + ").v",
  }));
  const [spec] = await generateBehavior(new MockProvider([answer({ path: file.path, setup: "", checks: runs })]), [
    file,
  ]);
  assert.equal(spec.checks.at(-1)?.expect, "a");
  assert.match(spec.checks.at(-1)!.name, /空选项/);
});

test("setup.py checks inspect literal metadata without executing the file", async () => {
  const source = (dep: string) => "raise Exception('must never execute')\nsetup(install_requires=['" + dep + "'])";
  const file = { path: "setup.py", base: source("lib>=1"), ours: source("lib>=2"), theirs: source("lib>=1,<4") };
  const checks = ["1.5", "2", "4"].map((v) => ({ name: v, run: "accepts:lib:" + v }));
  const [spec] = await generateBehavior(new MockProvider([answer({ path: file.path, setup: "", checks })]), [file]);
  assert.deepEqual(
    spec.checks.map((c) => c.expect),
    ["false", "true", "false"],
  );
  const [report] = await probeBehavior([{ ...file, candidate: source("lib>=2,<4") }], [spec]);
  assert.ok(report.observations.every((r) => r.candidate === r.expect));
  await assert.rejects(
    probeBehavior([{ ...file, candidate: "setup(install_requires=dynamic())" }], [spec]),
    /静态声明/,
  );
  await assert.rejects(
    probeBehavior(
      [{ ...file, candidate: file.ours }],
      [{ ...spec, checks: [{ name: "x", run: "import os", expect: "x" }] }],
    ),
    /只允许/,
  );
});
