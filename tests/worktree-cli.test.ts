import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runWorktree } from "../src/cli/worktree.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { resolveConflictsWithAgent } from "../src/cli/worktreeResolve.ts";
import { mergeBranchesAsync } from "../src/core/worktreeMerge.ts";
import { ensureExcludedOnce } from "../src/core/worktrees.ts";

function fixture(t: TestContext, conflict: boolean) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jys-cli-merge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "tester");
  git("config", "user.email", "tester@example.com");
  mkdirSync(path.join(dir, ".jysharness"));
  writeFileSync(path.join(dir, ".jysharness", "settings.json"), '{"provider":"mock"}');
  const file = path.join(dir, "message.txt");
  writeFileSync(file, "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "task");
  writeFileSync(file, "task\n");
  git("commit", "-qam", "task");
  git("checkout", "-q", "main");
  if (conflict) {
    writeFileSync(file, "main\n");
    git("commit", "-qam", "main");
  }
  return { dir, file, git };
}

test("worktree merge accepts boolean flags before branches in a fresh repository", async (t) => {
  const { dir, file, git } = fixture(t, false);
  assert.equal(await runWorktree(["merge", "--no-ff", "task"], dir), 0);
  assert.equal(readFileSync(file, "utf8").trim(), "task");
  assert.equal(git("rev-parse", "HEAD^2"), git("rev-parse", "task"));
});

test("merge rejects a branch that advanced while verify was running", async t => {
  const { dir, git } = fixture(t, false);
  const before = git("rev-parse", "main");
  git("worktree", "add", "-q", path.join(dir, ".harness", "worktrees", "task"), "task");
  const previousTask = git("rev-parse", "task");
  const code = await runWorktree(["merge", "task", "--verify", "git commit -q --allow-empty -m changed"], dir);
  assert.notEqual(git("rev-parse", "task"), previousTask);
  assert.equal(code, 1);
  assert.equal(git("rev-parse", "main"), before);
  assert.equal(existsSync(path.join(dir, ".harness", "repo.lock")), false);
});

function mockResolution(t: TestContext, content: string, review?: string) {
  const model = new MockProvider([
    { toolCalls: [{ name: "Read", input: { file_path: "message.txt" } }] },
    { toolCalls: [{ name: "Write", input: { file_path: "message.txt", content } }] },
    { text: "done" },
    ...(review ? [{ text: review }] : []),
  ]);
  t.mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
  return model;
}

const mergeArgs = ["merge", "--force-merge", "--resolve-with-agent", "task", "--verify"];
const passingReview = JSON.stringify({ verdict: "pass", files: [{ path: "message.txt", ours: "main", theirs: "task" }] });

for (const complete of [true, false]) {
  test("agent merge sends explicit requirements to both stages and " + (complete ? "commits" : "rolls back missing checks"), async t => {
    const { dir, git } = fixture(t, true);
    const before = git("rev-parse", "HEAD");
    const requirements = ["保留 main", "另起一行展示 task"];
    const checks = ["main", "task"].map((quote, i) => ({ index: i + 1, path: "message.txt", quote }));
    const model = mockResolution(t, "main\ntask\n", complete ? JSON.stringify({ ...JSON.parse(passingReview), checks }) : passingReview);
    const code = await runWorktree([...mergeArgs, "node -v", "--requirement", requirements[0], "--requirement", requirements[1]], dir);
    assert.equal(code, complete ? 0 : 1);
    assert.equal(git("rev-parse", "HEAD") === before, !complete);
    for (const requirement of requirements) assert.ok(JSON.stringify(model.requests[0].messages).includes(requirement));
    const block = model.requests[3].messages[0].content[0];
    assert.ok(block.type === "text");
    assert.deepEqual(JSON.parse(block.text).requirements, requirements);
    assert.equal(existsSync(path.join(dir, ".git", "MERGE_HEAD")), false);
  });
}

test("merge rejects blank, oversized or ambiguous acceptance requirements before resolving", async t => {
  const { dir, git } = fixture(t, true);
  const before = git("rev-parse", "HEAD");
  for (const args of [["--requirement", " "], ["--requirement", "x".repeat(8200)], ["second", "--requirement", "keep both"]]) {
    assert.equal(await runWorktree([...mergeArgs, "node -v", ...args], dir), 2);
  }
  assert.equal(git("rev-parse", "HEAD"), before);
});

test("agent merge keeps VIP pricing and discount, checks their combination and asks for approval", async t => {
  const { dir, file, git } = fixture(t, true);
  const vip = "  if (vip) p *= 0.9;";
  const discount = "  if (p >= 100) p -= 20;";
  const prices = (...rules: string[]) => ["module.exports = (p, vip) => {", ...rules, "  return p;", "};", ""].join("\n");
  writeFileSync(file, prices(vip));
  git("commit", "-qam", "VIP pricing");
  git("checkout", "-q", "task");
  writeFileSync(file, prices(discount));
  git("commit", "-qam", "discount over 100");
  git("checkout", "-q", "main");
  const before = git("rev-parse", "HEAD");
  await ensureExcludedOnce(dir);
  const merged = prices(vip, discount);
  mockResolution(t, merged, JSON.stringify({
    verdict: "pass", files: [{ path: "message.txt", ours: vip, theirs: discount }],
  }));
  let asked = false;
  const result = await mergeBranchesAsync(dir, {
    branches: ["task"],
    resolver: ({ branch }) => resolveConflictsWithAgent(dir, branch, {
      verify: "node -v",
      regressions: [`node -e "const price=require('./message.txt'),eq=require('assert').equal;eq(price(50,true),45);eq(price(200,false),180);eq(price(200,true),160)"`],
      confirm: async files => {
        assert.equal(git("rev-parse", "HEAD"), before);
        assert.equal(files[0].candidate, merged);
        asked = true;
        return true;
      },
    }),
  });
  assert.equal(asked, true, result.error ?? "未请求确认");
  assert.equal(result.ok, true, result.error ?? "未完成合并");
  assert.equal(git("rev-parse", "HEAD^2"), git("rev-parse", "task"));
});

test("agent merge aborts on human rejection and restores the original files", async t => {
  const { dir, git } = fixture(t, true);
  const before = git("rev-parse", "HEAD");
  await ensureExcludedOnce(dir);
  mockResolution(t, "main\ntask\n", passingReview);
  const result = await mergeBranchesAsync(dir, {
    branches: ["task"],
    resolver: ({ branch }) => resolveConflictsWithAgent(dir, branch, { verify: "node -v", confirm: async () => false }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /人工确认/);
  assert.equal(git("rev-parse", "HEAD"), before);
  assert.equal(git("status", "--porcelain"), "");
});

test("automatic resolution rejects a missing hunk even when an unrelated change survives", async t => {
  const { dir, git, file } = fixture(t, true);
  git("checkout", "-q", "main~1");
  writeFileSync(file, "base\nshared\nold\n");
  git("commit", "-qam", "new common base");
  const common = git("rev-parse", "HEAD");
  git("checkout", "-qb", "ours");
  writeFileSync(file, "vip\nshared\nold\n");
  git("commit", "-qam", "VIP");
  git("checkout", "-qb", "theirs", common);
  writeFileSync(file, "discount\nshared\nnew\n");
  git("commit", "-qam", "discount and update");
  git("checkout", "-q", "ours");
  const model = mockResolution(t, "vip\nshared\nnew\n");
  await ensureExcludedOnce(dir);
  const result = await mergeBranchesAsync(dir, {
    branches: ["theirs"],
    resolver: ({ branch }) => resolveConflictsWithAgent(dir, branch, { verify: "node -v" }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /待合入分支有整段/);
  assert.equal(model.requests.length, 3);
  assert.equal(git("status", "--porcelain"), "");
});

test("agent merge blocks a one-sided edit even when the test suite only covers VIP pricing", async t => {
  const { dir, file, git } = fixture(t, true);
  const vip = "module.exports = (p, vip) => vip ? p * 0.9 : p;\n";
  const discount = "module.exports = p => p >= 100 ? p - 20 : p;\n";
  writeFileSync(file, vip);
  git("commit", "-qam", "VIP pricing");
  git("checkout", "-q", "task");
  writeFileSync(file, discount);
  git("commit", "-qam", "discount over 100");
  git("checkout", "-q", "main");
  const before = git("rev-parse", "HEAD");
  const model = mockResolution(t, vip);
  const check = "require('assert').equal(require('./message.txt')(50,true),45)";
  execFileSync(process.execPath, ["-e", check], { cwd: dir });
  assert.equal(await runWorktree([...mergeArgs, 'node -e "' + check + '"'], dir), 1);
  assert.equal(model.requests.length, 3);
  assert.equal(git("rev-parse", "HEAD"), before);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(existsSync(path.join(dir, ".git/MERGE_HEAD")), false);
});

for (const exitCode of [0, 1]) {
  test("agent merge runs verification before commit (exit " + exitCode + ")", async (t) => {
    const { dir, file, git } = fixture(t, true);
    const before = git("rev-parse", "HEAD");
    const model = mockResolution(t, "main\ntask\n", passingReview);
    const cmd = 'node -e "if(require(\'fs\').existsSync(\'.git/MERGE_HEAD\')) process.exit(' + exitCode + ')"';
    const code = await runWorktree(["merge", "--force-merge", "--resolve-with-agent", "task", "--verify", cmd], dir);
    assert.equal(code, exitCode);
    assert.equal(model.requests.length, exitCode ? 3 : 4);
    assert.equal(existsSync(path.join(dir, ".git", "MERGE_HEAD")), false);
    if (exitCode) {
      assert.equal(git("rev-parse", "HEAD"), before);
      assert.equal(readFileSync(file, "utf8").trim(), "main");
    } else {
      assert.equal(git("rev-parse", "HEAD^2"), git("rev-parse", "task"));
      assert.equal(readFileSync(file, "utf8").trim().replaceAll("\r\n", "\n"), "main\ntask");
      const review = model.requests[3];
      assert.deepEqual(review.tools, []);
      assert.equal(review.messages.length, 1);
      const payload = review.messages[0].content[0];
      assert.ok(payload.type === "text");
      assert.deepEqual(JSON.parse(payload.text), [{
        path: "message.txt", base: "base\n", ours: "main\n", theirs: "task\n", candidate: "main\ntask\n",
      }]);
    }
  });
}

for (const [name, review] of [
  ["business ambiguity", JSON.stringify({ verdict: "manual", reason: "优惠顺序不明确" })],
  ["malformed response", "ok"],
  ["invented evidence", passingReview.replace('"task"', '"missing"')],
]) {
  test("agent merge aborts on " + name + " even after verification passed", async t => {
    const { dir, git } = fixture(t, true);
    const before = git("rev-parse", "HEAD");
    const model = mockResolution(t, "main\ntask\n", review);
    assert.equal(await runWorktree([...mergeArgs, "node -v"], dir), 1);
    assert.equal(model.requests.length, 4);
    assert.equal(git("rev-parse", "HEAD"), before);
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(existsSync(path.join(dir, ".git/MERGE_HEAD")), false);
  });
}

test("agent merge runs all requested regressions before review, even with --force-merge", async t => {
  const { dir, git } = fixture(t, true);
  const model = mockResolution(t, "main\ntask\n", passingReview);
  const failed = await runWorktree([...mergeArgs, "node -v", "--regression", "node -v", "--regression", 'node -e "process.exit(1)"'], dir);
  assert.equal(failed, 1);
  assert.equal(model.requests.length, 3);
  assert.equal(git("status", "--porcelain"), "");
});

test("agent merge refuses a staged rewrite made by the verification command", async t => {
  const { dir, git } = fixture(t, true);
  const before = git("rev-parse", "HEAD");
  const model = mockResolution(t, "main\ntask\n", passingReview);
  assert.equal(await runWorktree([...mergeArgs, "git checkout HEAD -- message.txt"], dir), 1);
  assert.equal(model.requests.length, 3);
  assert.equal(git("rev-parse", "HEAD"), before);
  assert.equal(git("status", "--porcelain"), "");
});

test("rebase resolves the task branch even when the main directory has the same name", async t => {
  const { dir, git } = fixture(t, false);
  const name = path.basename(dir);
  const original = git("rev-parse", "main");
  assert.equal(await runWorktree(["rebase", name, "--onto", "task"], dir), 1);
  assert.equal(git("rev-parse", "main"), original);
  assert.equal(await runWorktree(["create", name], dir), 0);
  assert.equal(await runWorktree(["rebase", name, "--onto", "task"], dir), 0);
  assert.equal(git("rev-parse", "jys/" + name), git("rev-parse", "task"));
  assert.equal(git("rev-parse", "main"), original);
});


test("conflicts reads the linked checkout index from a subdirectory", async t => {
  const { dir, git } = fixture(t, true);
  const linked = path.join(dir, ".harness", "worktrees", "conflicting");
  git("worktree", "add", linked, "task");
  assert.throws(() => git("-C", linked, "merge", "main"));
  const output: string[] = [];
  t.mock.method(console, "log", (message: string) => output.push(message));
  assert.equal(await runWorktree(["conflicts"], dir), 0);
  assert.equal(await runWorktree(["conflicts"], path.join(linked, ".jysharness")), 1);
  assert.ok(output.some(line => line.trim() === "message.txt"));
});
