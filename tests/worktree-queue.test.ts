import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runWorktree } from "../src/cli/worktree.ts";
import { runVerify, withMergeQueue, withRepoLock } from "../src/core/worktreeOps.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { git } from "../scripts/review-cases.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "queue-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const run = (...args: string[]) => git(root, args).trim();
  run("init", "-q", "-b", "main");
  run("config", "user.name", "tester");
  run("config", "user.email", "tester@example.com");
  function commit(name: string) {
    writeFileSync(path.join(root, name), name);
    run("add", name);
    run("commit", "-qm", name);
  }
  mkdirSync(path.join(root, ".jysharness"));
  writeFileSync(path.join(root, ".jysharness", "settings.json"), '{"provider":"mock"}');
  run("add", ".jysharness/settings.json");
  commit("base");
  const start = run("rev-parse", "HEAD");
  for (const name of ["a", "b"]) {
    run("checkout", "-qb", name, "main");
    commit(name);
  }
  run("checkout", "-q", "main");
  const log = path.join(root, ".git", "runs");
  const script = path.join(root, ".git", "verify.cjs");
  function verify(body = "") {
    writeFileSync(script, [
      "const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process')",
      "const root = path.dirname(__dirname), has = fs.existsSync",
      "const git = (...args) => cp.execFileSync('git', args, { cwd:root, encoding:'utf8' }).trim()",
      // Another candidate can hold repo.lock briefly while adding its worktree.
      // The queue lock must stay held, but repo.lock must be released while we run.
      "const repoLock=path.join(root,'.harness','repo.lock'), queueLock=path.join(root,'.harness','merge-queue.lock')",
      "const lockDeadline=Date.now()+3000",
      "while (has(repoLock)) {",
      " if (!has(queueLock) || Date.now()>=lockDeadline) throw Error('queue lock lost or repo lock held during verification')",
      " Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20)",
      "}",
      "if (!has(queueLock)) throw Error('queue lock missing')",
      "if (!process.env.JYS_TASK_ID || process.env.JYS_TASK_ID !== path.basename(process.cwd())) throw Error('identity')",
      "const state = ['a','b'].filter(x => has(x)).join('')",
      "fs.appendFileSync(path.join(__dirname, 'runs'), state+' '+process.env.JYS_TASK_ID+'\\n')",
      body,
    ].join("\n"));
    return 'node "' + script + '"';
  }
  function clean() {
    assert.equal(run("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
    assert.equal(run("status", "--porcelain"), "");
    for (const name of ["repo.lock", "merge-queue.lock"]) assert.ok(!existsSync(path.join(root, ".harness", name)));
  }
  const queue = (...args: string[]) => runWorktree(["merge", "--merge-queue", ...args], root);
  return { root, run, start, queue, clean, verify, log };
}

test("queue validates the exact chain in parallel, skips duplicate and fast-forward checks", async t => {
  const { queue, verify, log, clean, run, start } = fixture(t);
  const command = verify([
    "if (git('rev-parse','HEAD') !== '" + start + "') throw Error('published too soon')",
    "if (state === 'a') {",
    " const until = Date.now() + 15000",
    " while (!fs.readFileSync(path.join(__dirname,'runs'),'utf8').includes('ab ')) {",
    "  if (Date.now() > until) throw Error('no overlap')",
    "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30)",
    " }",
    "}",
  ].join("\n"));
  assert.equal(await queue("a", "a", "b", "--jobs", "2", "--verify", command), 0);
  const rows = readFileSync(log, "utf8").trim().split("\n").map(row => row.split(" "));
  assert.deepEqual(rows.map(r => r[0]).sort(), ["a", "ab", "b"]);
  assert.equal(new Set(rows.map(r => r[1])).size, 3);
  assert.equal(run("rev-parse", "HEAD^1"), run("rev-parse", "refs/heads/a"));
  assert.equal(run("rev-parse", "HEAD^2"), run("rev-parse", "refs/heads/b"));
  clean();
});

for (const [label, body] of [
  ["later failure", "if(state==='ab') process.exit(1)"],
  ["tracked edit", "fs.appendFileSync('base','bad')"],
  ["moved source", "git('branch','-f','a','main')"],
  ["changed requirements", "git('config','branch.a.jysRequirements',JSON.stringify({branch:'a',start:git('rev-parse','main'),requirements:['changed']}))"],
  ["moved target", "git('commit','--allow-empty','-qm','external')"],
]) test("queue refuses publication on " + label, async t => {
  const { queue, verify, clean, run, start, log } = fixture(t);
  const branches = label === "later failure" ? ["a", "b"] : ["a"];
  assert.equal(await queue(...branches, "--verify", verify(body), "--resolve-with-agent", "--force-merge"), 1);
  assert.ok(existsSync(log));
  if (label === "moved target") assert.equal(run("log", "-1", "--format=%s"), "external");
  else assert.equal(run("rev-parse", "HEAD"), start);
  clean();
});

test("queue enforces flags, serializes queue owners but allows short repo lock", async t => {
  const { root, queue, run, start } = fixture(t);
  assert.equal(await queue("a"), 2);
  assert.equal(await queue("a", "--verify", "node -v", "--precheck", " "), 2);
  assert.equal(await runWorktree(["merge", "a", "--precheck", "node -v"], root), 2);
  for (const value of ["0", "4", "1.5"]) assert.equal(await queue("a", "--verify", "node -v", "--jobs", value), 2);
  assert.equal(await queue("a", "--verify", "node -v", "--review-cache", "exact"), 2);
  const order: string[] = [];
  const results = await Promise.all([1, 2].map(n => withMergeQueue(root, async () => {
    order.push("start" + n);
    assert.ok((await withRepoLock(root, () => true)).ok);
    await new Promise(r => setTimeout(r, 30));
    order.push("end" + n);
  })));
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(order, ["start1","end1","start2","end2"]);
  assert.equal(run("rev-parse","HEAD"), start);
});

test("a precheck rejects the first commit before either full suite starts, including with --force-merge", async t => {
  const { queue, verify, clean, run, start, log } = fixture(t);
  assert.equal(await queue("a", "b", "--jobs", "2", "--force-merge", "--precheck", 'node -e "process.exit(1)"', "--verify", verify()), 1);
  assert.equal(existsSync(log), false);
  assert.equal(run("rev-parse","HEAD"), start);
  clean();
  assert.equal(await queue("a", "--precheck", "node -v", "--verify", verify("process.exit(1)")), 1);
  assert.ok(existsSync(log));
  assert.equal(run("rev-parse","HEAD"), start);
  clean();
});

for (const source of [true, false]) test("failure cancels a running " + (source ? "source" : "combined") + " test and its child", async t => {
  const { queue, verify, clean, run, start, root } = fixture(t);
  const errors: string[] = [];
  t.mock.method(console, "error", (...args: string[]) => errors.push(args.join(" ")));
  const command = verify([
    "const childFile = path.join(__dirname,'child-pid')",
    "if (state === 'a') {",
    " const until = Date.now() + 15000",
    " while (!has(childFile) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30)",
    " console.error('first-candidate-regression'); process.exit(1)",
    "} else {",
    " const nested = cp.spawn(process.execPath, ['-e','setTimeout(()=>{},20000)'])",
    " fs.writeFileSync(childFile, String(nested.pid))",
    " nested.on('exit',()=>fs.writeFileSync(path.join(__dirname,'finished'),'done'))",
    "}",
  ].join("\n"));
  assert.equal(await queue("a", "b", "--jobs", "2", "--verify", command, ...(source ? [] : ["--force-merge"])), 1);
  assert.match(errors.join(" "), /first-candidate-regression/);
  assert.equal(existsSync(path.join(root, ".git", "finished")), false);
  const pid = Number(readFileSync(path.join(root, ".git", "child-pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), {code: "ESRCH"});
  assert.equal(run("rev-parse","HEAD"), start);
  clean();
});

test("queued conflict does not start a model request before a failed predecessor", async t => {
  const { queue, verify, clean, run, start, root } = fixture(t);
  run("checkout", "-q", "b");
  writeFileSync(path.join(root, "a"), "different");
  run("add", "a");
  run("commit", "-qm", "conflicting add");
  run("checkout", "-q", "main");
  const model = new MockProvider([]);
  t.mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
  const errors: string[] = [];
  t.mock.method(console, "error", (...args: string[]) => errors.push(args.join(" ")));
  const command = verify("setTimeout(()=>{console.error('prior-regression');process.exit(1)}, 1500)");
  assert.equal(await queue("a", "b", "--jobs", "2", "--verify", command, "--force-merge", "--resolve-with-agent"), 1);
  assert.match(errors.join(" "), /prior-regression/);
  assert.equal(model.requests.length, 0);
  assert.equal(run("rev-parse","HEAD"), start);
  clean();
});

test("a pre-cancelled verification cannot launch its command", async t => {
  const { root, log } = fixture(t);
  const result = await runVerify(root, "echo started > .git/runs", 1000, "cancel", AbortSignal.abort());
  assert.equal(result.ok, false);
  assert.equal(existsSync(log), false);
});

test("queue respects local merge.ff=false and preserves verification link targets", async t => {
  const { root, queue, verify, log, run, clean } = fixture(t);
  run("config", "merge.ff", "false");
  const command = verify([
    "const shared = path.join(__dirname, 'shared')",
    "fs.mkdirSync(shared, {recursive:true})",
    "fs.writeFileSync(path.join(shared, 'sentinel'), 'preserve')",
    "fs.symlinkSync(shared, 'node_modules', process.platform === 'win32' ? 'junction' : 'dir')",
  ].join("\n"));
  assert.equal(await queue("a", "--verify", command), 0);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 2);
  assert.equal(run("rev-parse", "HEAD^2"), run("rev-parse", "refs/heads/a"));
  assert.ok(existsSync(path.join(root, ".git", "shared", "sentinel")));
  clean();
});
