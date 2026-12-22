/** 从项目历史提取真实源码及原测试，拆成三个任务，离线实测队列。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runMergeQueue } from "../src/core/mergeQueue.ts";
import { withMergeQueue } from "../src/core/worktreeOps.ts";
import { ensureExcludedOnce } from "../src/core/worktrees.ts";

const fix = "d6f8aea773c79f1fb6ca6af25ecc51dc06b8ff93";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", timeout: 30000 });
const files = {
  tree: "src/core/worktrees.ts", ops: "src/core/worktreeOps.ts", merge: "src/core/worktreeMerge.ts",
  coreTest: "tests/worktree-core.test.ts", resolveTest: "tests/worktree-merge-resolve.test.ts",
  mergeTest: "tests/worktree-merge.test.ts",
};
const modes = ["source", "chain", "conflict", "pass", "smoke"];
const selected = process.argv.slice(2);
for (const mode of selected.length ? selected : modes) {
  assert.ok(modes.includes(mode));
  const scratch = mkdtempSync(path.join(tmpdir(), "jys-queue-replay-"));
  const root = path.join(scratch, "repo");
  const run = (...args: string[]) => git(root, ...args).trim();
  mkdirSync(root);
  try {
    function extract(file: string, rev = fix) {
      const dest = path.join(root, file);
      mkdirSync(path.dirname(dest), {recursive:true});
      writeFileSync(dest, git(process.cwd(), "show", rev + ":" + file));
    }
    function commit(name: string) {
      run("add", ".");
      run("commit", "-qm", name);
    }
    run("init", "-q", "-b", "main");
    run("config", "user.name", "queue-replay");
    run("config", "user.email", "replay@example.com");
    writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    extract(files.tree, fix + "^");
    extract(files.ops);
    extract(files.merge, fix + "^");
    commit("base");
    run("checkout", "-qb", "restore");
    extract(files.coreTest);
    if (mode === "pass") extract(files.tree);
    commit("restore deleted worktree");
    run("checkout", "-qb", "resolver", "main");
    extract(files.merge);
    extract(files.resolveTest);
    if (mode === "conflict") writeFileSync(path.join(root, files.coreTest), readFileSync(files.coreTest));
    commit("merge conflict resolution");
    run("checkout", "-qb", "preflight", "main");
    extract(files.mergeTest);
    commit("merge preflight tests");
    run("checkout", "-q", "main");
    await ensureExcludedOnce(root);
    const branches = ["restore","resolver","preflight"];
    const revisions = new Map(["main", ...branches].map(b => [b, run("rev-parse", b)]));
    const runner = path.join(scratch, "verify.cjs");
    const log = path.join(scratch, "events");
    writeFileSync(runner, [
      "const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path')",
      "const id = fs.readdirSync('tests').sort().map(f=>f.slice('worktree-'.length).split('.')[0]).join('+')",
      "const env = { ...process.env, TMP:__dirname, TEMP:__dirname, TMPDIR:__dirname }",
      "const record = state => fs.appendFileSync(path.join(__dirname,'events'), JSON.stringify({ id, state, time:Date.now(), pid:process.pid })+'\\n')",
      "record('start')",
      "const r = cp.spawnSync(process.execPath, ['--test','--test-concurrency=1','tests/*.test.ts'], {env,encoding:'utf8',timeout:90000})",
      "process.stdout.write(r.stdout || '')",
      "process.stderr.write(r.stderr || '')",
      "record(r.status===0 ? 'pass' : 'fail')",
      "process.exit(r.status ?? 2)",
    ].join("\n"));
    let resolverCalls = 0;
    let reason = "";
    const start = Date.now();
    try {
      const result = await withMergeQueue(root, () => runMergeQueue(root, {
        into:"main", branches, revisions, jobs:3, force:mode !== "source",
        verify:'node "' + runner + '"',
        ...(mode === "smoke" ? { precheck:"node --test --test-name-pattern=names tests/worktree-core.test.ts" } : {}),
        validateInputs() {},
        async resolve() {
          resolverCalls++;
          return { ok:false, detail:"记录冲突处理调用，离线停止" };
        },
      }));
      if (!result.ok) throw new Error(result.error);
    } catch (err) { reason = String(err); }
    const ms = Date.now() - start;
    const events = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(s => JSON.parse(s)) : [];
    const published = run("rev-parse","HEAD") !== revisions.get("main");
    assert.equal(run("worktree","list","--porcelain").match(/^worktree /gm)?.length, 1);
    assert.equal(run("status","--porcelain"), "");
    for (const name of ["merge-queue.lock","repo.lock"]) assert.ok(!existsSync(path.join(root,".harness",name)));
    assert.equal(published, mode === "pass", reason);
    assert.equal(!reason, published, reason);
    if (published) for (const branch of branches) run("merge-base", "--is-ancestor", branch, "HEAD");
    const started = events.filter(e => e.state === "start");
    const stopped = started.filter(e => !events.some(x => x.pid === e.pid && x.state !== "start"));
    for (const {pid} of stopped) assert.throws(() => process.kill(pid, 0), { code:"ESRCH" });
    assert.equal(resolverCalls, 0, "前序失败，不应调用冲突处理器");
    if (mode === "pass") {
      assert.equal(events.filter(e => e.state === "pass").length, 3);
    } else if (mode === "smoke") {
      assert.match(reason, /快速检查 restore 验证失败/);
      assert.equal(started.length, 0);
    } else {
      assert.match(reason, /合并 restore 验证失败/);
      assert.ok(events.some(e => e.id === "core" && e.state === "fail"));
    }
    console.log(JSON.stringify({mode, ms, published, resolverCalls, started:started.length, stopped:stopped.length,
      events: events.map(e => [e.id, e.state, e.time - start]), reason:reason.slice(0,160)}));
  } finally {
    rmSync(scratch, {recursive:true, force:true, maxRetries:5});
  }
}
