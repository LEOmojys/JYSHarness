import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BackgroundPool } from "../src/core/backgroundPool.ts";
import { formatJob, JobManager } from "../src/core/jobs.ts";
import { Session } from "../src/core/session.ts";
import { runVerify } from "../src/core/worktreeOps.ts";
import { createWorktree } from "../src/core/worktrees.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { memoryPressure } from "../src/sandbox/resources.ts";
import { runCommand } from "../src/sandbox/commands.ts";
import { startServer } from "../src/server/app.ts";
import { Logger } from "../src/util/log.ts";

const timeout = { timeout: 60_000 };
const logger = new Logger("error");
const opts = (cwd: string) => ({ cwd, policy: { mode: "workspace-write" as const, workspaceRoot: cwd } });
function workspace(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "jys resource "));
  const prev = process.env.HARNESS_MIN_FREE_MEMORY_MB;
  process.env.HARNESS_MIN_FREE_MEMORY_MB = "1";
  const cleanup: Array<() => Promise<void>> = [];
  t.after(async () => {
    try {
      await Promise.all(cleanup.map(stop => stop()));
    } finally {
      if (prev === undefined) delete process.env.HARNESS_MIN_FREE_MEMORY_MB;
      else process.env.HARNESS_MIN_FREE_MEMORY_MB = prev;
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  writeFileSync(path.join(root, "worker.cjs"), `
    const fs = require("node:fs");
    const name = process.argv[2];
    fs.writeFileSync(name + ".ready", "ready");
    const deadline = Date.now() + 30000;
    const timer = setInterval(() => {
      if (Date.now() > deadline) process.exit(2);
      if (!fs.existsSync(name + ".hold")) {
        fs.writeFileSync(name + ".done", "ok");
        clearInterval(timer);
      }
    }, 50);
  `);
  return { root, cleanup };
}
function forcePressure() {
  // Exercise the real OS probe safely without exhausting the host.
  process.env.HARNESS_MIN_FREE_MEMORY_MB = String(Math.ceil(os.totalmem() / 2 ** 20) + 1);
}
async function ready(dir: string, name: string) {
  for (let i = 0; i < 250; i++) {
    if (existsSync(path.join(dir, name + ".ready"))) return;
    await delay(50);
  }
  assert.fail("worker did not start: " + name);
}

test("background: defaults bound one session to 3 and the process to 6, with bounded queue and shutdown", timeout, async t => {
  const { root, cleanup } = workspace(t);
  const pool = new BackgroundPool({});
  const [a, b, c] = [new JobManager(pool), new JobManager(pool), new JobManager(pool)];
  for (const mgr of [a, b, c]) cleanup.push(() => mgr.killAll());
  const submit = (mgr: JobManager, name: string) => {
    writeFileSync(path.join(root, name + ".hold"), "");
    return mgr.start("node worker.cjs " + name, opts(root));
  };
  const first = [0, 1, 2].map(i => submit(a, "a" + i));
  const fourth = submit(a, "a3");
  assert.equal(fourth.status, "queued");
  assert.match(fourth.waitReason!, /会话.*3/);
  assert.equal(fourth.child, undefined);
  const next = [0, 1, 2].map(i => submit(b, "b" + i));
  assert.ok([...first, ...next].every(j => j.status === "running"));
  const seventh = submit(c, "c0");
  assert.match(seventh.waitReason!, /进程.*6/);
  for (let i = 0; i < 30; i++) assert.equal(submit(c, "wait" + i).status, "queued");
  const overflow = submit(c, "overflow");
  assert.equal(overflow.status, "failed");
  assert.equal(overflow.resourceBlocked, true);
  assert.match(overflow.output, /队列已满/);
  await Promise.all(["a0", "a1", "a2", "b0", "b1", "b2"].map(name => ready(root, name)));
  assert.ok(!existsSync(path.join(root, "a3.ready")));
  assert.ok(!existsSync(path.join(root, "c0.ready")));
  rmSync(path.join(root, "b0.hold"));
  await ready(root, "c0"); // a3 is earlier, but session A has no slot
  assert.equal(fourth.status, "queued");
  await c.killAll();
  assert.equal(c.busy, false);
  assert.ok(!existsSync(path.join(root, "wait0.ready")));
  rmSync(path.join(root, "a0.hold"));
  await ready(root, "a3");
  assert.equal(fourth.status, "running");
  await Promise.all([a.killAll(), b.killAll(), c.killAll()]);
  assert.ok([a, b, c].every(mgr => !mgr.busy));
});

test("background: real Git worktrees run npm builds in order and recover capacity after failure", timeout, async t => {
  const { root, cleanup } = workspace(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true });
  git("init", "-q");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "resource-example", scripts: { build: "node worker.cjs build" } }));
  git("add", "worker.cjs", "package.json");
  git("-c", "user.name=Harness", "-c", "user.email=test@example.invalid", "commit", "-qm", "test project");
  const a = await createWorktree(root, "build-a");
  const b = await createWorktree(root, "build-b");
  assert.ok(a.ok && b.ok);
  const pool = new BackgroundPool({ HARNESS_MAX_BACKGROUND_JOBS: "1" });
  const first = new JobManager(pool);
  const second = new JobManager(pool);
  cleanup.push(() => first.killAll(), () => second.killAll());
  const build = process.platform === "win32" ? "npm.cmd run build" : "npm run build";
  writeFileSync(path.join(a.path, "build.hold"), "");
  const original = first.start(build, opts(a.path));
  const fail = second.start("node -e \"process.exit(7)\"", opts(b.path));
  const queued = second.start(build, opts(b.path));
  assert.equal(queued.status, "queued");
  await ready(a.path, "build");
  assert.ok(!existsSync(path.join(b.path, "build.ready")));
  rmSync(path.join(a.path, "build.hold"));
  await second.waitFor(queued.id, 20_000);
  assert.equal(original.status, "done", original.output);
  assert.equal(fail.status, "failed");
  assert.equal(queued.status, "done", queued.output);
  for (const dir of [a.path, b.path]) assert.equal(readFileSync(path.join(dir, "build.done"), "utf8"), "ok");
  assert.ok(!existsSync(path.join(root, "build.done")));
});

test("low memory: foreground and worktree verification do not start; queued work wakes without resubmission", timeout, async t => {
  const { root, cleanup } = workspace(t);
  const jobs = new JobManager();
  cleanup.push(() => jobs.killAll());
  forcePressure();
  assert.match(memoryPressure()!, /可用内存/);
  const foreground = await runCommand("node worker.cjs fg", opts(root));
  assert.equal(foreground.resourceBlocked, true);
  const verify = await runVerify(root, "node worker.cjs verify");
  assert.equal(verify.ok, false);
  assert.equal(verify.code, null);
  assert.match(verify.tail, /验证未启动/);
  const job = jobs.start("node worker.cjs delayed", opts(root));
  let cleaned = false;
  const completion = job.cleanup.then(() => { cleaned = true; });
  await Promise.resolve();
  assert.equal(cleaned, false);
  assert.equal(job.status, "queued");
  assert.match(formatJob(job), /可用内存/);
  assert.equal(job.child, undefined);
  for (const name of ["fg", "verify", "delayed"]) assert.ok(!existsSync(path.join(root, name + ".ready")));
  process.env.HARNESS_MIN_FREE_MEMORY_MB = "1";
  assert.equal((await jobs.waitFor(job.id, 12_000))?.status, "done", job.output);
  await completion;
  assert.ok(cleaned && !jobs.busy);
  assert.ok(existsSync(path.join(root, "delayed.done")));
  assert.ok((await runVerify(root, "node worker.cjs verify")).ok);
});

test("queue: expiry, cancellation and changed directory cannot start delayed commands", timeout, async t => {
  const { root, cleanup } = workspace(t);
  forcePressure();
  const jobs = new JobManager(new BackgroundPool({ HARNESS_JOB_QUEUE_TIMEOUT_MS: "100" }));
  cleanup.push(() => jobs.killAll());
  const expired = jobs.start("node worker.cjs expired", opts(root));
  await jobs.waitFor(expired.id, 3000);
  assert.equal(expired.status, "failed");
  assert.match(expired.output, /排队超时/);
  const controller = new AbortController();
  const cancelled = jobs.start("node worker.cjs cancelled", { ...opts(root), signal: controller.signal });
  controller.abort();
  assert.equal(cancelled.status, "killed");
  const local = path.join(root, "local");
  mkdirSync(local);
  const other = new JobManager();
  cleanup.push(() => other.killAll());
  const stale = other.start("node worker.cjs stale", { ...opts(root), cwd: local });
  renameSync(local, path.join(root, "original"));
  mkdirSync(local);
  process.env.HARNESS_MIN_FREE_MEMORY_MB = "1";
  await other.waitFor(stale.id, 5000);
  assert.equal(stale.status, "failed");
  assert.equal(stale.resourceBlocked, false);
  assert.match(stale.output, /工作目录已变化/);
  assert.ok([expired, cancelled, stale].every(j => !j.child));
  assert.equal(jobs.busy, false);
});

test("queue: real tool approval is rechecked after a session revokes it", timeout, async t => {
  const { root, cleanup } = workspace(t);
  forcePressure();
  const session = new Session({
    workspaceRoot: root, settings: { permissionMode: "default", sandboxMode: "workspace-write" },
    rules: emptyRuleSet(), provider: new MockProvider([
      { toolCalls: [{ name: "Bash", input: { command: "node worker.cjs forbidden", run_in_background: true } }] },
      { text: "submitted", stopReason: "end_turn" },
    ]), model: "mock", logger, approve: async () => "allow",
  });
  await session.init();
  cleanup.push(() => session.jobs.killAll());
  let content = "";
  for await (const e of session.send("build", new AbortController().signal)) {
    if (e.type === "tool_end") content = e.result.content;
  }
  assert.match(content, /queued job_1/);
  session.approvals.revoke();
  process.env.HARNESS_MIN_FREE_MEMORY_MB = "1";
  const stale = await session.jobs.waitFor("job_1", 5000);
  assert.equal(stale?.status, "failed");
  assert.match(stale!.output, /权限/);
  assert.ok(!stale?.child && !existsSync(path.join(root, "forbidden.ready")));
});

test("Web: low-memory queue is visible and cancellable without killing another session's job", timeout, async t => {
  const { root, cleanup } = workspace(t);
  forcePressure();
  const make = () => new Session({ workspaceRoot: root, settings: { sandboxMode: "workspace-write" },
    rules: emptyRuleSet(), provider: new MockProvider([]), model: "mock", logger, approve: async () => "deny" });
  const first = make(), second = make();
  await first.init();
  const server = await startServer({ session: first, makeSession: async () => second, logger, port: 0, providerId: "mock" });
  cleanup.push(() => server.close());
  const post = (route: string, body: object) => fetch(server.url + "api/" + route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const a = first.jobs.start("node worker.cjs a", opts(root));
  const rows = await (await fetch(server.url + "api/jobs")).json();
  assert.equal(rows[0].status, "queued");
  assert.match(rows[0].waitReason, /可用内存/);
  assert.equal((await post("sessions", { action: "new" })).status, 200);
  const b = second.jobs.start("node worker.cjs b", opts(root));
  assert.equal(a.id, b.id);
  const result = await post("jobs", { action: "kill", id: a.id, session: first.sessionId });
  assert.deepEqual(await result.json(), { ok: true });
  assert.equal(a.status, "killed");
  assert.equal(b.status, "queued");
  assert.ok(!a.child && !b.child);
});
