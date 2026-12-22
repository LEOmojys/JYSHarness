import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runWorktree } from "../src/cli/worktree.ts";
import { branchRequirements } from "../src/core/worktreeRequirements.ts";
import { parseReview, stagedCandidate, validateReviewPaths } from "../src/core/conflictReview.ts";
import { stageBlob, stageSample } from "../scripts/review-cases.ts";
import { movedFunctions } from "../src/core/reviewDependencies.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { getText } from "../src/core/types.ts";

const declaration = "import { discount } from './discount.js';";
const currency = "export const currency = 'USD';";
const caller = "export function price(n) { return discount(n); }";
const local = "function discount(n) {\n  return n * 0.9;\n}";
const helper = { path: "discount.js", candidate: "export " + local + "\n" };
const conflict = {
  path: "price.js",
  base: local.replace(" * 0.9", "") + "\n" + caller + "\n",
  ours: local + "\n" + caller + "\nexport const version = 2;\n",
  theirs: declaration + "\n" + caller + "\n" + currency + "\n",
  candidate: declaration + "\n" + caller + "\n" + currency + "\nexport const version = 2;\n",
};
const reply = {
  verdict: "pass", files: [{ path: conflict.path, ours: declaration, theirs: currency }],
  related: [{ path: helper.path, quote: "return n * 0.9;" }],
  checks: [{ index: 1, path: helper.path, quote: "return n * 0.9;" }, { index: 2, path: conflict.path, quote: currency }],
};

function setup(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "jys-dependency-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  function git(...args: string[]) {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  }
  git("init", "-q", "-b", "main");
  git("config", "user.name", "tester");
  git("config", "user.email", "test@example.org");
  git("config", "core.autocrlf", "false");
  mkdirSync(path.join(root, ".jysharness"));
  writeFileSync(path.join(root, ".jysharness/settings.json"), '{"provider":"mock"}');
  const save = (name: string, data: string) => writeFileSync(path.join(root, name), data);
  save(conflict.path, conflict.base);
  git("add", ".");
  git("commit", "-qm", "base");
  return { root, git, save };
}

test("requirements follow the local branch, never a sibling, tag, stale history or renamed task", async t => {
  const { root, git } = setup(t);
  const run = (...args: string[]) => runWorktree(args, root);
  assert.equal(await run("create", "cost", "--requirement", "货币为美元"), 0);
  const rev = git("rev-parse", "jys/cost");
  assert.deepEqual(branchRequirements(root, "refs/heads/jys/cost", rev), ["货币为美元"]);
  assert.deepEqual(branchRequirements(root, "main", rev), []);
  git("tag", "cost");
  assert.deepEqual(branchRequirements(root, "cost", rev), []);
  assert.equal(await run("remove", path.join(root, ".harness/worktrees/cost")), 0);
  assert.equal(await run("create", "cost", "--requirement", "保留折扣"), 0);
  assert.deepEqual(branchRequirements(root, "jys/cost", rev), ["货币为美元", "保留折扣"]);
  assert.equal(await run("requirements", "jys/cost", "--requirement", "新要求"), 0);
  assert.deepEqual(branchRequirements(root, "jys/cost", rev), ["新要求"]);
  git("branch", "-m", "jys/cost", "jys/renamed");
  assert.throws(() => branchRequirements(root, "jys/renamed", rev), /重新绑定/);
  const unrelated = git("commit-tree", "HEAD^{tree}", "-m", "different history");
  git("config", "--local", "branch.jys/renamed.jysRequirements", JSON.stringify({
    branch: "jys/renamed", start: unrelated, requirements: ["stale"],
  }));
  assert.throws(() => branchRequirements(root, "jys/renamed", rev), /重新绑定/);
  assert.equal(await run("requirements", "jys/renamed", "--clear"), 0);
  assert.deepEqual(branchRequirements(root, "jys/renamed", rev), []);
  assert.equal(await run("create", "blank", "--requirement", " "), 2);
  assert.equal(await run("requirements", "main", "--clear", "--requirement", "x"), 2);
});

test("proof requires an exact import, a unique unmodified caller and an isolated matching function", () => {
  const check = (candidate: string, dependency = helper) => movedFunctions({ ...conflict, candidate }, [dependency]);
  assert.equal(check(conflict.candidate).length, 1);
  for (const candidate of [conflict.candidate.replace("discount.js", "unrelated.js"),
    conflict.candidate.replace("discount(n)", "discount(0)"), conflict.candidate.replace(caller, ""),
    conflict.candidate.replace("return discount", "return 0; return discount")]) assert.deepEqual(check(candidate), []);
  for (const candidate of [helper.candidate.replace("0.9", "0.5"), helper.candidate.replace("0.9", "external"),
    helper.candidate + "log();", helper.candidate.replace("export ", "")]) {
    assert.deepEqual(check(conflict.candidate, { ...helper, candidate }), []);
  }
  const verify = (related: unknown) => parseReview(JSON.stringify({ ...reply, related }), [conflict], "ast", [], [helper]);
  assert.equal(verify(reply.related), undefined);
  for (const invalid of [[], null, [{ path: "other.js", quote: "return n * 0.9;" }],
    [{ path: helper.path, quote: "return n * 0.5;" }], [{ path: helper.path, quote: "export function discount(n) {" }]]) {
    assert.ok(verify(invalid));
  }
  const unrelated = { ...reply, files: [{ ...reply.files[0], ours: "export const version = 2;" }],
    related: [{ path: helper.path, quote: "export function discount(n) {" }] };
  assert.ok(parseReview(JSON.stringify(unrelated), [conflict], "ast", [], [helper]));
  assert.deepEqual(movedFunctions({ ...conflict, base: conflict.ours }, [helper]), []);
});

test("cross-file evidence reads Git objects only and preserves hard stops", t => {
  const { root, git, save } = setup(t);
  git("read-tree", "--empty");
  const snapshot = stageSample(root, conflict, [helper]);
  const stage = stageBlob.bind(null, root);
  save(helper.path, "not staged");
  const assess = () => stagedCandidate(root, snapshot, "ast", [helper.path]);
  assert.throws(() => stagedCandidate(root, snapshot), /整段/);
  assert.deepEqual(assess().related, [helper]);
  stage(helper.path, helper.candidate.replace("0.9", "0.5"));
  assert.throws(assess, /整段/);
  stage(helper.path, "outside", "120000");
  assert.throws(assess, /普通文件/);
  stage(helper.path, helper.candidate);
  stage(conflict.path, conflict.theirs);
  assert.throws(assess, /仅保留/);
  for (const invalid of ["../a.js", "a/.secret.js", ".env", "price.js", "C:/x.ts", "/a.js", "a\\b.js", ".git/config.js"]) {
    assert.throws(() => validateReviewPaths([invalid], ["price.js"]));
  }
});

test("merge reads stored criteria for both branches, deduplicates and verifies the actual staged dependency", async t => {
  const { root, git, save } = setup(t);
  assert.equal(await runWorktree(["requirements", "main", "--requirement", "九折"], root), 0);
  assert.equal(await runWorktree(["create", "currency", "--requirement", "美元"], root), 0);
  const task = path.join(root, ".harness/worktrees/currency");
  writeFileSync(path.join(task, conflict.path), conflict.theirs);
  writeFileSync(path.join(task, helper.path), helper.candidate);
  git("-C", task, "add", "price.js", "discount.js");
  git("-C", task, "commit", "-qm", "currency");
  save(conflict.path, conflict.ours);
  git("commit", "-qam", "price");
  const model = new MockProvider([
    { toolCalls: [{ name: "Read", input: { file_path: conflict.path } }] },
    { toolCalls: [{ name: "Write", input: { file_path: conflict.path, content: conflict.candidate } }] },
    { text: "done" }, { text: JSON.stringify(reply) },
  ]);
  t.mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
  const code = await runWorktree(["merge", "jys/currency", "--resolve-with-agent", "--verify", "node -v",
    "--requirement", "美元", "--review-file", helper.path], root);
  assert.equal(code, 0);
  const request = JSON.parse(getText(model.requests[3].messages[0].content));
  assert.deepEqual(request.requirements, ["九折", "美元"]);
  assert.deepEqual(request.related, [helper]);
  assert.equal(git("rev-parse", "HEAD^2"), git("rev-parse", "jys/currency"));
});
