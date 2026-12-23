import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { Session } from "../src/core/session.ts";
import { dependencies, waitForDependencies } from "../src/core/jobDependencies.ts";
import { emptyRuleSet, parseRule } from "../src/permissions/rules.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { BashTool } from "../src/tools/shell.ts";
import { prepareCall, ToolRegistry } from "../src/tools/registry.ts";
import type { ToolResult } from "../src/tools/types.ts";
import { Logger } from "../src/util/log.ts";

const suite = testWorkspace("job-dependencies");
const timeout = { timeout: 45_000 };
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const build = npm + " run build";
const verify = npm + " run test:dist";
type Input = Record<string, unknown>;
async function fixture(t: TestContext, batches: Input[][]) {
  const root = mkdtempSync(join(suite, "project-"));
  const prev = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = join(suite, "home");
  const provider = new MockProvider(batches.flatMap(batch => [
    { toolCalls: batch.map(input => ({ name: "Bash", input })) }, { text: "done" },
  ]));
  const session = new Session({ workspaceRoot: root, provider, model: provider.model,
    settings: { sandboxMode: "workspace-write", permissionMode: "bypassPermissions" },
    rules: emptyRuleSet(), logger: new Logger("error"), approve: async () => "deny" });
  t.after(async () => {
    await session.jobs.killAll();
    if (prev === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = prev;
  });
  await session.init();
  const send = async (signal = AbortSignal.timeout(35_000), onWait?: () => void) => {
    const results: ToolResult[] = [];
    for await (const event of session.send("build and verify", signal)) {
      if (event.type === "tool_end") results.push(event.result);
      if (event.type === "notice" && event.text.includes("正在等待前置任务")) onWait?.();
    }
    return results;
  };
  const start = (command: string) => session.jobs.start(command, {
    cwd: session.cwd, policy: { mode: "workspace-write", workspaceRoot: session.workspaceRoot },
  });
  return { session, root, start, send, provider };
}

function project(root: string) {
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "artifact"), "stale");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "dependency-check", scripts: {
    build: "node build.cjs", "test:dist": "node verify.cjs",
  } }));
  writeFileSync(join(root, "build.cjs"), [
    'const fs = require("node:fs");',
    'setTimeout(() => { if (fs.existsSync("fail")) process.exit(7);',
    'fs.writeFileSync("dist/artifact", "fresh"); }, 500);',
  ].join("\n"));
  writeFileSync(join(root, "verify.cjs"), [
    'const fs = require("node:fs");',
    'const artifact = fs.readFileSync("dist/artifact", "utf8");',
    'fs.appendFileSync("observed", artifact); console.log(artifact);',
  ].join("\n"));
}

test("a real npm test:dist waits for the same-batch background build even when depends_on is omitted", timeout, async t => {
  const { root, send, session } = await fixture(t, [[{ command: build, run_in_background: true }, { command: verify }]]);
  project(root);
  const results = await send();
  assert.equal(session.jobs.get("job_1")?.status, "done", JSON.stringify(results));
  assert.deepEqual(results[1]?.metadata?.dependencies, ["job_1"]);
  assert.equal(results[1]?.metadata?.exitCode, 0, results[1]?.content);
  assert.equal(readFileSync(join(root, "observed"), "utf8"), "fresh");
  t.diagnostic("npm test:dist waited " + results[1]?.metadata?.dependencyMs + "ms and read fresh output");
});

test("a failed npm build cannot validate stale dist; a new foreground build can recover", timeout, async t => {
  const { root, send, session } = await fixture(t, [
    [{ command: build, run_in_background: true }, { command: verify }],
    [{ command: build }, { command: verify }],
  ]);
  project(root);
  writeFileSync(join(root, "fail"), "");
  const failed = await send();
  assert.equal(session.jobs.get("job_1")?.status, "failed");
  assert.match(failed[1]!.content, /job_1 failed/);
  assert.ok(!existsSync(join(root, "observed")));
  assert.equal(readFileSync(join(root, "dist", "artifact"), "utf8"), "stale");
  rmSync(join(root, "fail"));
  assert.equal((await send())[1]?.metadata?.exitCode, 0);
  assert.equal(readFileSync(join(root, "observed"), "utf8"), "fresh");
});

test("declared jobs must all succeed before background submission, and timeouts have no side effects", timeout, async t => {
  const next = { command: "node verify.cjs", run_in_background: true, depends_on: ["job_1", "job_2"] };
  const { root, start, session, send } = await fixture(t, [
    [{ ...next, dependency_wait_ms: 15 }], [next],
  ]);
  project(root);
  writeFileSync(join(root, "hold.cjs"), 'const fs=require("node:fs");const t=setInterval(()=>{if(fs.existsSync("go"))clearInterval(t)},50);');
  const first = start("node hold.cjs");
  const second = start("node build.cjs");
  const timed = await send();
  assert.match(timed[0]!.content, /still pending/);
  assert.equal(session.jobs.list().length, 2);
  assert.equal(first.status, "running");
  assert.ok(!existsSync(join(root, "observed")));
  const pending = send();
  await session.jobs.waitFor(second.id, 10_000);
  assert.equal(second.status, "done");
  assert.equal(session.jobs.list().length, 2);
  writeFileSync(join(root, "go"), "");
  const result = (await pending)[0]!;
  assert.deepEqual(result.metadata?.dependencies, [first.id, second.id]);
  assert.equal(result.metadata?.jobId, "job_3");
  assert.equal((await session.jobs.waitFor("job_3", 10_000))?.status, "done");
  assert.equal(readFileSync(join(root, "observed"), "utf8"), "fresh");
});

test("missing, killed, denied and cancelled dependencies never start their command", timeout, async t => {
  const cmd = { command: "node verify.cjs", depends_on: ["job_1", "job_2"] };
  const { root, start, session, send } = await fixture(t, [[cmd], [cmd], [cmd]]);
  project(root);
  const first = start('node -e "setTimeout(()=>{},20000)"');
  assert.match((await send())[0]!.content, /Unknown or expired dependency job_2/);
  const second = start('node -e "setTimeout(()=>{},15000)"');
  const controller = new AbortController();
  const waiting = waitForDependencies([first.id, second.id], session.jobs, 10_000, controller.signal);
  controller.abort();
  assert.match((await waiting)!.content, /cancelled/);
  assert.equal(first.status, "running");
  session.rules.deny.push(parseRule("JobOutput", "deny")!);
  assert.match((await send())[0]!.content, /read policy/);
  session.rules.deny.pop();
  const pending = send();
  await delay(100);
  await session.jobs.killAndWait(second.id);
  assert.match((await pending)[0]!.content, /job_2 killed/);
  assert.equal(first.status, "running");
  assert.ok(!existsSync(join(root, "observed")));
});

test("an omitted dependency on retry stays enforced for this request but not a new user request", timeout, async t => {
  const command = "node verify.cjs";
  const { root, send } = await fixture(t, [
    [{ command, depends_on: ["job_99"] }, { command, run_in_background: true }], [{ command }],
  ]);
  project(root);
  const results = await send();
  assert.equal(results.length, 2);
  for (const r of results) assert.match(r.content, /Unknown or expired dependency job_99/);
  assert.ok(!existsSync(join(root, "observed")));
  assert.equal((await send())[0]?.metadata?.exitCode, 0);
  assert.ok(existsSync(join(root, "observed")));
});

test("a queued prerequisite and permission revocation cannot let a dependent command through", timeout, async t => {
  const { root, start, session, send } = await fixture(t, [
    [{ command: "node verify.cjs", depends_on: ["job_1"], dependency_wait_ms: 0 }],
    [{ command: "node verify.cjs", depends_on: ["job_1"] }],
  ]);
  project(root);
  const key = "HARNESS_MIN_FREE_MEMORY_MB";
  const prev = process.env[key];
  const restore = () => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; };
  t.after(restore);
  process.env[key] = "999999999";
  const job = start("node build.cjs");
  assert.equal(job.status, "queued");
  assert.match((await send())[0]!.content, /still pending/);
  let notified = false;
  const blocked = await send(AbortSignal.timeout(15_000), () => {
    notified = true;
    setImmediate(() => { session.approvals.revoke(); restore(); });
  });
  assert.equal(notified, true);
  assert.equal(job.status, "done");
  assert.ok(blocked[0]?.isError);
  assert.ok(!existsSync(join(root, "observed")));
});

test("only standalone distribution tests infer dependencies; malformed declarations fail validation", async t => {
  const { session } = await fixture(t, []);
  const jobs = session.jobs;
  const finish = jobs.builds.begin(session.cwd, build)!;
  assert.match((await waitForDependencies(dependencies({ command: verify }, session.cwd, jobs), jobs, 0,
    new AbortController().signal))!.content, /foreground build is still running/);
  finish(false, false);
  assert.deepEqual(dependencies({ command: verify }, session.cwd, jobs), ["failed"]);
  jobs.builds.background(session.cwd, "pnpm build", "job_7");
  for (const command of ["npm test", "npm run test", "echo npm run test:dist", "npm run test:dist; echo ok"]) {
    assert.deepEqual(dependencies({ command }, session.cwd, jobs), []);
  }
  assert.deepEqual(dependencies({ command: verify }, join(session.cwd, "other"), jobs), []);
  assert.deepEqual(dependencies({ command: "yarn test:build", depends_on: ["job_3"] }, session.cwd, jobs), ["job_3", "job_7"]);
  const registry = new ToolRegistry().register(BashTool);
  for (const invalid of [null, "job_1", [], ["job_0"], ["job_1", "job_1"], ["job_1; echo"], Array.from({ length: 9 }, (_, i) => "job_" + (i + 1))]) {
    assert.ok(prepareCall(registry, { name: "Bash", id: "a", input: { command: verify, depends_on: invalid } }).validationError);
  }
  for (const dependency_wait_ms of [-1, 1.5, 120001]) {
    assert.ok(prepareCall(registry, { name: "Bash", id: "b", input: { command: verify, dependency_wait_ms } }).validationError);
  }
});
