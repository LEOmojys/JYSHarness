import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JobManager } from "../src/core/jobs.ts";
import { Session } from "../src/core/session.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { startServer } from "../src/server/app.ts";
import { Logger } from "../src/util/log.ts";
import { createWorktree } from "../src/core/worktrees.ts";
import { runCommand, shellForPlatform } from "../src/sandbox/commands.ts";
import { buildSpawnPlan } from "../src/sandbox/policy.ts";

const options = { skip: process.platform !== "win32", timeout: 60_000 };
const prefix = "S-1-5-21-1247368019-270625071-";
function workspace(t: TestContext) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "jys lease 项目 "));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(path.join(cwd, ".harness", "tmp"), { recursive: true });
  mkdirSync(path.join(cwd, ".jysharness"));
  writeFileSync(path.join(cwd, "source.txt"), "initial");
  return cwd;
}
const context = (cwd: string, mode: "workspace-write" | "read-only" = "workspace-write") =>
  ({ cwd, policy: { workspaceRoot: cwd, mode } });
function acl(cwd: string) {
  return execFileSync("icacls.exe", [".", "/T", "/L"], { cwd, encoding: "utf8", windowsHide: true });
}
async function until(predicate: () => boolean, message: string) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await delay(50);
  }
  assert.fail(message);
}
const hold = "Set-Content ready.txt ok; while (!(Test-Path release.txt)) { Start-Sleep -Milliseconds 100 }; Set-Content done.txt ok";

test("Windows: CLI ends its background jobs when the one-shot session exits", options, t => {
  const cwd = workspace(t);
  const scenario = path.join(cwd, "scenario.json");
  writeFileSync(scenario, JSON.stringify([
    { toolCalls: [{ name: "Bash", input: {
      command: "Set-Content ready.txt ok; Start-Sleep -Seconds 5; Set-Content done.txt late",
      run_in_background: true,
    } }] },
    { toolCalls: [{ name: "JobOutput", input: { job_id: "job_1", wait_ms: 1800 } }] },
    { text: "scenario-complete", stopReason: "end_turn" },
  ]));
  const output = execFileSync(process.execPath, [
    path.resolve("src/cli/main.ts"), "--provider", "mock", "--script", scenario,
    "--workspace", cwd, "-y", "-p", "exercise background lifecycle",
  ], { cwd, encoding: "utf8", timeout: 20_000, windowsHide: true });
  assert.match(output, /scenario-complete/);
  assert.match(output, /status=running/);
  assert.ok(existsSync(path.join(cwd, "ready.txt")));
  assert.ok(!existsSync(path.join(cwd, "done.txt")), "a job outlived the CLI session");
  assert.ok(!acl(cwd).includes(prefix));
});

test("Windows: REPL keeps a job between prompts and drains it on /exit", options, t => {
  const cwd = workspace(t);
  const scenario = path.join(cwd, "rounds.json");
  writeFileSync(scenario, JSON.stringify([
    { toolCalls: [{ name: "Bash", input: { command: hold, run_in_background: true } }] },
    { text: "first-round", stopReason: "end_turn" },
    { toolCalls: [{ name: "JobOutput", input: { job_id: "job_1", wait_ms: 1800 } }] },
    { text: "second-round", stopReason: "end_turn" },
  ]));
  const output = execFileSync(process.execPath, [
    path.resolve("src/cli/main.ts"), "repl", "--provider", "mock", "--script", scenario, "--workspace", cwd, "-y",
  ], { input: "start\ncheck\n/exit\n", cwd, encoding: "utf8", timeout: 20_000, windowsHide: true });
  assert.match(output, /first-round[\s\S]*status=running[\s\S]*second-round/);
  assert.ok(existsSync(path.join(cwd, "ready.txt")));
  assert.ok(!acl(cwd).includes(prefix));
});

test("Windows: deleting a session and closing the server drain live background leases", options, async t => {
  const cwd = workspace(t);
  const logger = new Logger("error");
  const make = () => new Session({
    workspaceRoot: cwd, settings: { sandboxMode: "workspace-write" },
    rules: emptyRuleSet(), provider: new MockProvider([]), model: "mock-1", logger, approve: async () => "deny",
  });
  const first = make();
  const second = make();
  await first.init();
  const server = await startServer({
    session: first, makeSession: async () => second, logger, port: 0, providerId: "mock",
  });
  const post = (body: object) => fetch(server.url + "api/sessions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    assert.equal((await post({ action: "new" })).status, 200);
    first.jobs.start(hold, context(cwd));
    await until(() => existsSync(path.join(cwd, "ready.txt")), "first job did not start");
    assert.equal((await post({ action: "delete", id: first.sessionId })).status, 200);
    assert.ok(!acl(cwd).includes(prefix), "delete returned before cleanup");
    for (const name of ["a", "b"]) second.jobs.start(hold.replace("ready.txt", name + ".txt"), context(cwd));
    await until(() => ["a", "b"].every(name => existsSync(path.join(cwd, name + ".txt"))), "jobs did not start");
  } finally {
    await server.close();
  }
  assert.ok(!acl(cwd).includes(prefix), "close returned before cleanup");
});

test("Windows: planning is inert, preserves custom labels and removes only temporary ACLs", options, async t => {
  const cwd = workspace(t);
  execFileSync("icacls.exe", ["source.txt", "/setintegritylevel", "M"], { cwd });
  const before = acl(cwd);
  buildSpawnPlan("exit 1", { ...context(cwd), shell: shellForPlatform() });
  assert.equal(acl(cwd), before);
  const result = await runCommand("Set-Content source.txt changed; exit 7", context(cwd));
  assert.equal(result.exitCode, 7, result.stderr);
  assert.equal(readFileSync(path.join(cwd, "source.txt"), "utf8").trim(), "changed");
  assert.equal(acl(cwd), before);
  const ro = await runCommand("Set-Content source.txt forbidden -ErrorAction Stop", context(cwd, "read-only"));
  assert.notEqual(ro.exitCode, 0);
  assert.equal(acl(cwd), before);
});

test("Windows: concurrent reader and writers cannot revoke a live background lease", options, async t => {
  const cwd = workspace(t);
  const jobs = new JobManager();
  const job = jobs.start(hold, context(cwd));
  t.after(() => jobs.killAll());
  await until(() => existsSync(path.join(cwd, "ready.txt")), "background command did not start");
  const active = acl(cwd);
  assert.ok(active.includes(prefix));
  assert.doesNotMatch(active, /S-1-16-4096|Low Mandatory Level/);
  const [read, write] = await Promise.all([
    runCommand("Set-Content source.txt forbidden -ErrorAction Stop", context(cwd, "read-only")),
    runCommand("Set-Content second.txt ok -ErrorAction Stop", context(cwd)),
  ]);
  assert.notEqual(read.exitCode, 0);
  assert.equal(readFileSync(path.join(cwd, "source.txt"), "utf8"), "initial");
  assert.equal(write.exitCode, 0, write.stderr);
  assert.ok(existsSync(path.join(cwd, "second.txt")));
  assert.ok(acl(cwd).includes(prefix));
  writeFileSync(path.join(cwd, "release.txt"), "");
  await jobs.waitFor(job.id, 15000);
  assert.equal(job.status, "done", job.output);
  assert.ok(existsSync(path.join(cwd, "done.txt")));
  assert.ok(!acl(cwd).includes(prefix));
});

test("Windows: timeout and cancelled background command release their leases", options, async t => {
  const cwd = workspace(t);
  const result = await runCommand("Start-Sleep -Seconds 25", { ...context(cwd), timeoutMs: 1200 });
  assert.ok(result.timedOut);
  assert.ok(!acl(cwd).includes(prefix));
  const jobs = new JobManager();
  const job = jobs.start(hold, context(cwd));
  t.after(() => jobs.killAll());
  await until(() => existsSync(path.join(cwd, "ready.txt")), "background command did not start");
  assert.ok(await jobs.killAndWait(job.id));
  assert.ok(!acl(cwd).includes(prefix));
});

test("Windows: stale grants left by an abruptly terminated launcher are swept on next use", options, async t => {
  const cwd = workspace(t);
  const plan = buildSpawnPlan(hold, { ...context(cwd), shell: shellForPlatform() });
  const child = spawn(plan.command, plan.args, { cwd, env: plan.env, windowsHide: true });
  t.after(() => { child.kill(); });
  await until(() => existsSync(path.join(cwd, "ready.txt")), "command did not start");
  const closed = once(child, "close");
  child.kill("SIGKILL"); // bypass the Node cleanup handler to simulate a simultaneous crash
  await closed;
  assert.ok(acl(cwd).includes(prefix));
  const next = await runCommand("Write-Output ok", context(cwd, "read-only"));
  assert.equal(next.exitCode, 0, next.stderr);
  assert.ok(!acl(cwd).includes(prefix));
});

test("Windows: parent exit closes the job and revokes the lease without a new command", options, async t => {
  const cwd = workspace(t);
  const module = new URL("../src/sandbox/commands.ts", import.meta.url).href;
  const parent = spawn(process.execPath, ["--input-type=module", "-e",
    "import { runCommand } from " + JSON.stringify(module) + "; await runCommand(" +
    JSON.stringify(hold) + "," + JSON.stringify(context(cwd)) + ");",
  ], { cwd, stdio: "ignore", windowsHide: true });
  t.after(() => { parent.kill(); });
  await until(() => existsSync(path.join(cwd, "ready.txt")), "host command did not start");
  assert.ok(acl(cwd).includes(prefix));
  const closed = once(parent, "close");
  parent.kill("SIGKILL");
  await closed;
  await until(() => !acl(cwd).includes(prefix), "host lease was not reclaimed");
  writeFileSync(path.join(cwd, "release.txt"), "");
  await delay(350);
  assert.ok(!existsSync(path.join(cwd, "done.txt")));
});

test("Windows: an already aborted command cannot acquire a lease or start a shell", options, async t => {
  const cwd = workspace(t);
  const before = acl(cwd);
  await assert.rejects(runCommand("Set-Content unexpected.txt wrong", {
    ...context(cwd), signal: AbortSignal.abort(),
  }), { name: "AbortError" });
  assert.equal(acl(cwd), before);
});

test("Windows: unsafe config junction fails closed and rolls back partial grants", options, async t => {
  const cwd = workspace(t);
  const other = workspace(t);
  const local = path.join(cwd, ".jysharness");
  rmSync(local, { recursive: true });
  symlinkSync(other, local, "junction");
  const before = acl(other);
  const result = await runCommand("Set-Content unexpected.txt leaked", context(cwd));
  assert.equal(result.exitCode, 125);
  assert.match(result.stderr, /unsafe sandbox directory/);
  assert.ok(!existsSync(path.join(cwd, "unexpected.txt")));
  assert.equal(acl(other), before);
  assert.ok(!acl(cwd).includes(prefix));
});

test("Windows: real nested Git worktrees run npm builds, with isolated writes and usable TEMP", options, async t => {
  const root = workspace(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true });
  git("init", "-q");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "lease-test", version: "1.0.0", scripts: { test: "node build.cjs" } }));
  writeFileSync(path.join(root, "build.cjs"), `
    const fs = require("node:fs"), path = require("node:path");
    fs.writeFileSync(path.join(require("node:os").tmpdir(), "probe.txt"), "temp");
    fs.writeFileSync("artifact.txt", fs.readFileSync("source.txt"));
    for (const target of [process.env.OTHER_TREE, process.env.MAIN_TREE, ".harness/settings.json", ".jysharness/settings.json"]) {
      require("node:assert/strict").throws(() => fs.writeFileSync(target, "wrong"), /EPERM|EACCES/);
    }
    console.log("BUILD_OK");
  `);
  git("add", "build.cjs", "package.json", "source.txt");
  git("-c", "user.name=Sandbox", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  const a = await createWorktree(root, "feature-a");
  const b = await createWorktree(root, "feature-b");
  assert.ok(a.ok && b.ok);
  const build = async (cwd: string, other: string) => {
    const result = await runCommand("npm.cmd test", { ...context(cwd), env: {
      OTHER_TREE: path.join(other, "source.txt"), MAIN_TREE: path.join(root, "source.txt"),
    } });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /BUILD_OK/);
    assert.equal(readFileSync(path.join(cwd, "artifact.txt"), "utf8"), "initial");
    assert.equal(readFileSync(path.join(cwd, ".harness/tmp/probe.txt"), "utf8"), "temp");
  };
  await Promise.all([build(a.path, b.path), build(b.path, a.path)]);
  assert.equal(readFileSync(path.join(root, "source.txt"), "utf8"), "initial");
  assert.ok(!acl(root).includes(prefix));
});
