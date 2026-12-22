import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { runWorktree } from "../src/cli/worktree.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { behaviorSpecs, probeBehavior, witness, type BehaviorSpec } from "../src/core/reviewBehavior.ts";
import {
  parseReview,
  reviewCandidate,
  stagedCandidate,
  verifiedCandidate,
} from "../src/core/conflictReview.ts";
import { git, stageSample } from "../scripts/review-cases.ts";

const file = {
  path: "fee.js",
  base: "module.exports = x => x;",
  ours: "module.exports = x => x < 0 ? 0 : x;",
  theirs: "module.exports = x => x > 20 ? 20 : x;",
  candidate: "module.exports = x => {\n  if (x < 0) return 0;\n  return Math.min(x,20);\n};",
};
const spec: BehaviorSpec = {
  path: file.path,
  policy: "限制在闭区间 0 到 20",
  setup: "",
  checks: [
    { name: "floor", run: "return String(subject(-2))", expect: "0" },
    { name: "cap", run: "return String(subject(21))", expect: "20" },
    { name: "interior", run: "return String(subject(10))", expect: "10" },
  ],
};

async function staged(candidate = file.candidate, specs?: BehaviorSpec[]) {
  const root = mkdtempSync(path.join(tmpdir(), "behavior-test-"));
  try {
    git(root, ["init", "-q"]);
    const versions = stageSample(root, { ...file, candidate });
    assert.throws(() => stagedCandidate(root, versions), /请人工确认/);
    return await verifiedCandidate(root, versions, [], specs);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("behavior checks are explicit, bounded and bound to a single file", async () => {
  for (const bad of [
    [],
    [spec, spec],
    [{ ...spec, path: "x.py" }],
    [{ ...spec, checks: [] }],
    [{ ...spec, checks: [spec.checks[0], spec.checks[0]] }],
    [{ ...spec, setup: "x".repeat(65536) }],
  ]) {
    assert.throws(() => behaviorSpecs(bad));
  }
  await assert.rejects(probeBehavior([file], [{ ...spec, path: "other.js" }]), /缺少/);
  await assert.rejects(probeBehavior([{ ...file, base: null }], [spec]), /缺少/);
});

const draft = JSON.stringify([
  { path: file.path, setup: "", checks: spec.checks.map(({ name, run }) => ({ name, run })) },
]);

function feeRepo(t: TestContext, paths = [file.path]) {
  const root = mkdtempSync(path.join(tmpdir(), "behavior-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const run = (...args: string[]) => git(root, args).trim();
  run("init", "-q", "-b", "main");
  run("config", "user.name", "tester");
  run("config", "user.email", "tester@example.com");
  mkdirSync(path.join(root, ".jysharness"));
  writeFileSync(path.join(root, ".jysharness", "settings.json"), '{"provider":"mock"}');
  writeFileSync(
    path.join(root, "checks.json"),
    readFileSync(new URL("../examples/worktree-behavior.json", import.meta.url)),
  );
  function commit(content: string) {
    for (const target of paths) writeFileSync(path.join(root, target), content + "\n");
    run("add", ".");
    run("commit", "-qm", "change");
  }
  commit(file.base);
  run("checkout", "-qb", "task");
  commit(file.theirs);
  run("checkout", "-q", "main");
  commit(file.ours);
  return { root, run, head: run("rev-parse", "HEAD") };
}

const passingReview = {
  text: JSON.stringify({
    verdict: "pass",
    checks: [
      { index: 1, path: file.path, quote: "if (x < 0) return 0;" },
      { index: 2, path: file.path, quote: "return Math.min(x,20);" },
    ],
    files: [
      {
        path: file.path,
        ours: "if (x < 0) return 0;",
        theirs: "return Math.min(x,20);",
        oursCheck: "floor",
        theirsCheck: "cap",
      },
    ],
  }),
};
const mergeArgs = ["merge", "task", "--resolve-with-agent", "--force-merge", "--verify", "node -v"];
function writes(content: string, file_path = file.path) {
  return [
    { toolCalls: [{ name: "Read", input: { file_path } }] },
    { toolCalls: [{ name: "Write", input: { file_path, content: content + "\n" } }] },
    { text: "done" },
  ];
}

for (const automatic of [true, false])
  for (const valid of [true, false])
    test(
      "worktree " +
        (automatic ? "--auto-behavior" : "--behavior") +
        " verifies the staged tree and " +
        (valid ? "commits" : "rolls back"),
      async (t) => {
        const { root, run, head } = feeRepo(t);
        if (automatic) {
          assert.equal(await runWorktree(["requirements", "main", "--requirement", "floor at zero"], root), 0);
          assert.equal(await runWorktree(["requirements", "task", "--requirement", "cap at twenty"], root), 0);
          assert.equal(
            await runWorktree(
              [
                "merge",
                "task",
                "--resolve-with-agent",
                "--verify",
                "node -v",
                "--auto-behavior",
                "--behavior",
                "checks.json",
              ],
              root,
            ),
            2,
          );
        }
        const model = new MockProvider([
          ...(automatic ? [{ text: draft }] : []),
          ...writes(valid ? file.candidate : file.candidate.replace("x,20", "x,19")),
          passingReview,
        ]);
        t.mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
        const flags = automatic ? ["--auto-behavior"] : ["--behavior", "checks.json"];
        if (automatic && !valid) flags.push("--repair-attempts", "0");
        const result = await runWorktree([...mergeArgs, ...flags], root);
        assert.equal(result, valid ? 0 : 1);
        assert.equal(run("rev-parse", "HEAD") === head, !valid);
        assert.equal(existsSync(path.join(root, ".git", "MERGE_HEAD")), false);
        assert.equal(run("show", "HEAD:fee.js"), valid ? file.candidate : file.ours);
        assert.equal(model.requests.length, (valid ? 4 : 3) + Number(automatic));
        if (automatic) {
          const first = model.requests[0].messages[0].content[0];
          assert.ok(first.type === "text");
          assert.deepEqual(JSON.parse(first.text).requirements, ["floor at zero", "cap at twenty"]);
          assert.ok(!first.text.includes("candidate"));
          assert.ok(!JSON.stringify(model.requests[1].messages).includes("String(subject"));
        }
        if (valid) {
          const input = model.requests.at(-1)!.messages[0].content[0];
          assert.ok(input.type === "text");
          assert.equal(JSON.parse(input.text).behavior[0].observations.length, 3);
          assert.equal(input.text.includes("String(subject"), automatic);
        }
      },
    );

test("repair budget requires behavior checks and is bounded before merge", async t => {
  const { root, run, head } = feeRepo(t);
  for (const arg of ["-1", "4", "1.5", "2e0", "", " "]) {
    assert.equal(await runWorktree([...mergeArgs, "--auto-behavior", "--repair-attempts=" + arg], root), 2);
  }
  assert.equal(await runWorktree([...mergeArgs, "--repair-attempts", "1"], root), 2);
  assert.equal(run("rev-parse", "HEAD"), head);
  assert.equal(run("status", "--porcelain"), "");
});

const shortCap = file.candidate.replace("x,20", "x,19");
const broken = shortCap.replace("return 0", "return 1");
const autoArgs = [...mergeArgs, "--auto-behavior"];

test("queued conflict retries failed behavior, replays only exact evidence and reruns project tests", async t => {
  const { root, run, head } = feeRepo(t);
  const model = new MockProvider([
    { text: draft }, ...writes(shortCap), ...writes(file.candidate), passingReview,
    ...writes(file.candidate),
    ...writes(file.candidate), { text: '{"verdict":"manual"}' },
    ...writes(file.candidate), passingReview,
  ]);
  t.mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
  const log = path.join(root, ".git", "verify-log");
  const script = path.join(root, ".git", "verify.cjs");
  writeFileSync(script, "require('fs').appendFileSync(require('path').join(__dirname,'verify-log'), 'x')");
  const command = 'node "' + script + '"';
  const args = [...autoArgs.slice(0, 5), command, "--auto-behavior", "--merge-queue", "--review-cache", "exact"];
  assert.equal(await runWorktree(args, root), 0);
  assert.equal(run("show", "HEAD:fee.js"), file.candidate);
  assert.equal(model.requests.length, 8);
  assert.equal(readFileSync(log, "utf8"), "xx");
  // Only rewind this test fixture. Identical inputs still require editing, calibration and both verifications.
  run("checkout", "-qB", "main", head);
  assert.equal(await runWorktree(args, root), 0);
  assert.equal(model.requests.length, 11);
  assert.equal(readFileSync(log, "utf8"), "xxxx");
  run("checkout", "-qB", "main", head);
  writeFileSync(path.join(root, "other.txt"), "new dependency");
  run("add", "other.txt");
  run("commit", "-qm", "other tree");
  const changed = run("rev-parse", "HEAD");
  assert.equal(await runWorktree(args, root), 1);
  assert.equal(model.requests.length, 15);
  assert.equal(run("rev-parse", "HEAD"), changed);
  assert.equal(await runWorktree(args, root), 0);
  assert.equal(model.requests.length, 19);
  assert.equal(run("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  assert.equal(run("status", "--porcelain"), "");
});

test("a repair cannot rewrite another conflict that already passed", async t => {
  const other = "other.js";
  const { root, run, head } = feeRepo(t, [file.path, other]);
  const [plan] = JSON.parse(draft);
  const model = new MockProvider([
    { text: JSON.stringify([plan, { ...plan, path: other }]) },
    ...writes(file.candidate, other).slice(0, 2), ...writes(shortCap),
    ...writes(broken, other),
    ...writes(file.candidate),
  ]);
  t.mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
  assert.equal(await runWorktree(autoArgs, root), 1);
  assert.equal(model.requests.length, 9);
  assert.match(JSON.stringify(model.requests.at(-1)!.messages), /只能编辑本轮指定的冲突文件/);
  assert.equal(run("rev-parse", "HEAD"), head);
  assert.equal(run("status", "--porcelain"), "");
});

test("probe execution errors do not become repair instructions", async t => {
  const { root, run, head } = feeRepo(t);
  const model = new MockProvider([{ text: draft }, ...writes("throw Error('stop');"), ...writes(file.candidate)]);
  t.mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
  assert.equal(await runWorktree(autoArgs, root), 1);
  assert.equal(model.requests.length, 4);
  assert.equal(run("rev-parse", "HEAD"), head);
  assert.equal(run("status", "--porcelain"), "");
});

test("agent sees all mismatches, catches a new regression and commits only the twice-repaired tree", async t => {
  const { root, run, head } = feeRepo(t);
  const model = new MockProvider([
    { text: draft },
    ...writes(broken),
    ...writes(file.candidate.replace("x < 0", "x < 11")),
    ...writes(file.candidate),
    passingReview,
  ]);
  t.mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
  const result = await runWorktree([
    ...autoArgs, "--requirement", "floor at zero", "--requirement", "cap at twenty",
    "--regression", 'node -e "if(require(\'./fee.js\')(25)!==20)process.exit(1)"',
  ], root);
  assert.equal(result, 0);
  assert.equal(run("rev-parse", "HEAD^1"), head);
  assert.equal(run("rev-parse", "HEAD^2"), run("rev-parse", "task"));
  assert.equal(run("show", "HEAD:fee.js"), file.candidate);
  assert.equal(run("status", "--porcelain"), "");
  assert.equal(model.requests.length, 11);
  function feedback(index: number) {
    const msg = model.requests[index].messages.at(-1)!.content[0];
    assert.ok(msg.type === "text");
    const data = JSON.parse(msg.text.split("\n").at(-1)!);
    assert.deepEqual(data.requirements, ["floor at zero", "cap at twenty"]);
    assert.equal(data.failures[0].path, file.path);
    return data.failures[0].checks;
  }
  const review = model.requests.at(-1)!;
  assert.equal(review.messages.length, 1);
  const input = review.messages[0].content[0];
  assert.ok(input.type === "text");
  const data = JSON.parse(input.text);
  assert.equal(data.files[0].candidate.trim(), file.candidate);
  const frozen: BehaviorSpec["checks"] = data.behavior[0].generated.checks;
  assert.equal(frozen.length, spec.checks.length);
  for (const [i, check] of frozen.entries()) {
    assert.equal(check.name, spec.checks[i].name);
    assert.equal(check.expect, spec.checks[i].expect);
    assert.ok(check.run.includes(spec.checks[i].run));
  }
  assert.deepEqual(feedback(4), [
    { ...frozen[0], base: "-2", ours: "0", theirs: "-2", candidate: "1" },
    { ...frozen[1], base: "21", ours: "21", theirs: "20", candidate: "19" },
  ]);
  assert.deepEqual(feedback(7), [{ ...frozen[2], base: "10", ours: "10", theirs: "10", candidate: "0" }]);
});

test("manual behavior can opt into repairing a parent copy without changing the checks", async t => {
  const { root, run } = feeRepo(t);
  const original = run("show", "HEAD:checks.json");
  const model = new MockProvider([...writes(file.ours), ...writes(file.candidate), passingReview]);
  t.mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
  assert.equal(await runWorktree([...mergeArgs, "--behavior", "checks.json", "--repair-attempts", "1"], root), 0);
  assert.equal(model.requests.length, 7);
  assert.equal(run("show", "HEAD:checks.json"), original);
  assert.equal(run("show", "HEAD:fee.js"), file.candidate);
});

const stops: { name: string; turns: MockTurn[]; flags?: string[]; reason: RegExp }[] = [
  { name: "default repair budget", turns: [...writes(broken), ...writes(file.ours)], reason: /2 轮上限/ },
  { name: "explicit repair budget", turns: writes(broken), flags: ["--repair-attempts", "1"], reason: /1 轮上限/ },
  { name: "no change", turns: writes(shortCap), reason: /未改变候选内容/ },
  { name: "cycle", turns: [...writes(broken), ...writes(shortCap)], flags: ["--repair-attempts", "3"], reason: /重复了失败候选/ },
  { name: "out-of-scope write", turns: writes("[]", "checks.json"), reason: /未编辑失败文件/ },
  { name: "interrupted edit", turns: [...writes(broken).slice(0, 2), { error: { kind: "auth", message: "auth failed" } }], reason: /auth/ },
  { name: "failed regression", turns: writes(file.candidate), flags: ["--regression", 'node -e "process.exit(1)"'], reason: /功能回归检查/ },
  { name: "review refusal", turns: [...writes(file.candidate), { text: '{"verdict":"manual","reason":"ambiguous"}' }], reason: /ambiguous/ },
];

for (const scenario of stops) {
  test("repair rolls back on " + scenario.name, async t => {
    const { root, run, head } = feeRepo(t);
    const model = new MockProvider([{ text: draft }, ...writes(shortCap), ...scenario.turns, ...writes(file.candidate), passingReview]);
    t.mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
    const errors = t.mock.method(console, "error", () => {});
    assert.equal(await runWorktree([...autoArgs, ...(scenario.flags ?? [])], root), 1);
    assert.match(errors.mock.calls.map(c => c.arguments.join(" ")).join("\n"), scenario.reason);
    assert.equal(model.requests.length, 4 + scenario.turns.length);
    assert.equal(run("rev-parse", "HEAD"), head);
    assert.equal(run("status", "--porcelain"), "");
    assert.equal(existsSync(path.join(root, ".git", "MERGE_HEAD")), false);
    assert.equal(existsSync(path.join(root, ".harness", "repo.lock")), false);
  });
}

test("a reimplementation can reach model review only with two independent behavioral witnesses", async () => {
  const { behavior, files } = await staged(file.candidate, [spec]);
  const [report] = behavior;
  assert.equal(report.rewritten.length, 2);
  assert.equal(witness(report, "ours", "floor"), true);
  assert.equal(witness(report, "theirs", "cap"), true);
  assert.equal(witness(report, "ours", "interior"), false);
  const data = {
    path: file.path,
    ours: "if (x < 0) return 0;",
    theirs: "return Math.min(x,20);",
    oursCheck: "floor",
    theirsCheck: "cap",
  };
  const review = (changes: object) =>
    parseReview(JSON.stringify({ verdict: "pass", files: [{ ...data, ...changes }] }), files, "ast", [], [], behavior);
  assert.equal(review({}), undefined);
  assert.equal(review({ oursCheck: ["floor"], theirsCheck: ["cap"] }), undefined);
  report.observations.push({ ...report.observations[0], name: "floor-2" });
  assert.equal(review({ oursCheck: ["floor", "floor-2"] }), undefined);
  assert.ok(review({ oursCheck: ["floor", "floor-2", "cap"] }));
  for (const changes of [
    { oursCheck: "cap" },
    { theirsCheck: "interior" },
    { oursCheck: undefined },
    { ours: "missing" },
    { oursCheck: [] },
    { oursCheck: ["floor", "cap"] },
    { oursCheck: ["floor", "floor"] },
    { theirsCheck: ["cap", "missing"] },
  ])
    assert.ok(review(changes));
  assert.match(parseReview('{"verdict":"manual","reason":"ambiguous"}', files, "ast", [], [], behavior)!, /ambiguous/);
});

test("a deletion needs the actual removed ancestor line and a differential witness", async () => {
  const entry = "exports.old = true;";
  const keep = "exports.keep = true;";
  const added = "exports.extra = true;";
  const source = {
    path: file.path,
    base: entry + "\n" + keep,
    ours: keep,
    theirs: [entry, keep, added].join("\n"),
    candidate: keep + "\n" + added,
  };
  const [report] = await probeBehavior(
    [source],
    [
      {
        ...spec,
        checks: [
          { name: "removed", run: "return String('old' in subject)", expect: "false" },
          { name: "added", run: "return String(subject.extra)", expect: "true" },
        ],
      },
    ],
  );
  const result = (ours: string) =>
    JSON.stringify({
      verdict: "pass",
      files: [
        {
          path: file.path,
          ours,
          theirs: added,
          oursCheck: "removed",
          theirsCheck: "added",
        },
      ],
    });
  const proof = [{ ...report, rewritten: ["combined edit"] }];
  assert.equal(parseReview(result(entry), [source], "ast", [], [], proof), undefined);
  assert.ok(parseReview(result(entry), [source]));
  assert.ok(parseReview(result(keep), [source], "ast", [], [], proof));
  assert.ok(parseReview(result("exports.other = true;"), [source], "ast", [], [], proof));
});

test("cross-file DeepSeek behavior reviews have one bounded attempt and never accept truncation", async () => {
  const provider = new MockProvider([{ text: '{"verdict":"pass"}', stopReason: "max_tokens" }]);
  const report = (await probeBehavior([file], [spec]))[0];
  const issue = await reviewCandidate(
    { id: "deepseek", model: "deepseek-flash", stream: provider.stream.bind(provider) },
    [file],
    "ast",
    [],
    [{ path: "util.js", candidate: "exports.x = 1;" }],
    [{ ...report, rewritten: [] }],
  );
  assert.match(issue!, /没有完整结束/);
  assert.deepEqual(
    provider.requests.map((r) => r.maxTokens),
    [16384],
  );
});

test("generated reviews can retry truncation once, never retry a model denial", async () => {
  const report = (await probeBehavior([file], [spec]))[0];
  const provider = new MockProvider([
    { text: '{"verdict":"pass"}', stopReason: "max_tokens" },
    { text: '{"verdict":"manual","reason":"ambiguous"}' },
    { text: '{"verdict":"pass"}' },
  ]);
  const result = await reviewCandidate(
    { id: "deepseek", model: "test", stream: provider.stream.bind(provider) },
    [file],
    "ast",
    [],
    [],
    [{ ...report, generated: spec, rewritten: [] }],
  );
  assert.match(result!, /ambiguous/);
  assert.deepEqual(
    provider.requests.map((r) => [r.maxTokens, r.disableThinking]),
    [
      [16384, undefined],
      [4096, true],
    ],
  );
  assert.equal(provider.requests[0].signal, provider.requests[1].signal);
  assert.deepEqual(provider.requests[0].messages, provider.requests[1].messages);
});

test("no implicit relaxation for a parent copy, a missing side, a failed control or an unprobed file", async () => {
  await assert.rejects(staged(), /请人工确认/);
  await assert.rejects(staged(file.ours, [spec]), /仅保留/);
  await assert.rejects(staged(file.base, [spec]), /退回/);
  await assert.rejects(staged(file.candidate, [{ ...spec, checks: spec.checks.slice(1) }]), /独有行为/);
  await assert.rejects(staged(file.candidate.replace("x,20", "x,19"), [spec]), /cap/);
  await assert.rejects(staged(file.candidate, [{ ...spec, path: "other.js" }]), /请人工确认/);
});

test("fresh JS contexts have no host imports or ambient state and reject asynchronous and runaway programs", async () => {
  const setup = "globalThis.counter = (globalThis.counter || 0) + 1;";
  const [result] = await probeBehavior(
    [file],
    [
      {
        ...spec,
        setup,
        checks: spec.checks.map((c) => ({
          ...c,
          run: "return [counter,typeof process,typeof require,typeof fetch].join('/')",
        })),
      },
    ],
  );
  for (const row of result.observations) {
    for (const value of [row.base, row.ours, row.theirs, row.candidate])
      assert.equal(value, "1/undefined/undefined/undefined");
  }
  for (const candidate of ["while(true){}", "throw Error()", "module.exports=async()=>1", "module.exports=()=>''"]) {
    await assert.rejects(
      probeBehavior(
        [{ ...file, candidate }],
        [{ ...spec, checks: [{ name: "sync", run: "return subject('ok')", expect: "ok" }] }],
      ),
      /candidate 行为验证失败/,
    );
  }
});
