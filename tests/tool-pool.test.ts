import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import { ToolCapacity, ToolPool } from "../src/core/toolPool.ts";
import { resolve } from "node:path";

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function request(owner: string, name = "Read", signal = new AbortController().signal) {
  return { owner, name, signal };
}

test("agent scopes: overlapping reads can run, writer waits without occupying a slot, cancellation frees the queue", async () => {
  const pool = new ToolPool({ HARNESS_MAX_SUBAGENTS: "3" });
  const gate = latch();
  const started: string[] = [];
  const queue = (id: string, path: string, write: boolean, signal?: AbortSignal) => pool.run({
    ...request(id, "Agent", signal), agentAccess: { paths: [resolve(path)], write },
  }, async () => { started.push(id); await gate.wait; });
  const controller = new AbortController();
  const reads = [queue("A", "src", false), queue("B", "src/a", false)];
  const cancelled = queue("C", "src/a/file", true, controller.signal);
  const writer = queue("D", "src/a", true);
  const independent = queue("E", "src2", true);
  await tick();
  assert.deepEqual(started, ["A", "B", "E"]);
  controller.abort();
  await assert.rejects(cancelled, /取消/);
  gate.release();
  await Promise.all([...reads, writer, independent]);
  assert.deepEqual(started, ["A", "B", "E", "D"]);
});

test("a busy session yields to waiting owners, then rotates in order", async () => {
  const pool = new ToolPool({ HARNESS_MAX_PARALLEL_TOOLS: "1" });
  const order: string[] = [];
  await Promise.all(["a", "a", "a", "a", "b", "b", "c", "c"].map(owner =>
    pool.run(request(owner), async () => order.push(owner))));
  assert.deepEqual(order, ["a", "b", "a", "c", "b", "a", "c", "a"]);
});

test("blocked categories do not reserve slots, and like resources share caps", async () => {
  for (const [names, limit] of [
    [["Glob", "Grep", "Grep"], 2],
    [["Bash", "Bash", "Bash"], 2],
    [["Write", "Edit", "Edit", "Write", "Write"], 4],
    [["WebSearch", "WebFetch", "mcp__x__read", "WebFetch", "WebSearch"], 4],
  ] as const) {
    const pool = new ToolPool();
    const gate = latch();
    const started: string[] = [];
    const jobs = [...names, "Read"].map(name => pool.run(request("a", name), async () => {
      started.push(name);
      await gate.wait;
    }));
    await tick();
    gate.release();
    assert.deepEqual(started, [...names.slice(0, limit), "Read"]);
    await Promise.all(jobs);
    assert.equal(started.length, names.length + 1);
  }
});

test("queued work can expire or abort without touching the file or leaking listeners", async () => {
  const pool = new ToolPool({ HARNESS_TOOL_QUEUE_TIMEOUT_MS: "35" });
  const gate = latch();
  const target = "/same";
  const first = pool.run({ ...request("a", "Edit"), target }, () => gate.wait);
  const controller = new AbortController();
  let calls = 0;
  const pending = () => pool.run({ ...request("b", "Write", controller.signal), target }, async () => calls++);
  await assert.rejects(pending(), /超时/);
  const cancelled = pending();
  controller.abort();
  await assert.rejects(cancelled, /取消/);
  await assert.rejects(pending(), /取消/);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  gate.release();
  await first;
  assert.equal(calls, 0);
  await assert.rejects(pool.run({ ...request("c", "Write"), target }, () => { throw Error("failure"); }), /failure/);
  await pool.run({ ...request("c", "Edit"), target }, async () => calls++);
  assert.equal(calls, 1);
});

test("the pending queue has a hard bound and can be drained", async () => {
  const pool = new ToolPool({ HARNESS_MAX_PARALLEL_TOOLS: "1" });
  const gate = latch();
  const first = pool.run(request("first"), () => gate.wait);
  const backlog = Array.from({ length: 256 }, (_, i) => pool.run(request(String(i)), async () => i));
  await assert.rejects(pool.run(request("overflow"), async () => 0), /已满/);
  gate.release();
  await first;
  assert.equal((await Promise.all(backlog)).length, 256);
});

test("child tools make progress even with one execution slot and two waiting parents", async () => {
  const pool = new ToolPool({ HARNESS_MAX_PARALLEL_TOOLS: "1", HARNESS_TOOL_QUEUE_TIMEOUT_MS: "1000" });
  let parents = 0, leaves = 0, parentPeak = 0, leafPeak = 0;
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => pool.run(request("a", "Agent"), async () => {
    parentPeak = Math.max(parentPeak, ++parents);
    await pool.run(request("a"), async () => {
      leafPeak = Math.max(leafPeak, ++leaves);
      await tick();
      leaves--;
    });
    parents--;
    return i;
  })));
  assert.equal(parentPeak, 2);
  assert.equal(leafPeak, 1);
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5]);
});

test("pressure tolerates one late tick, shrinks on sustained lag and recovers gradually", () => {
  const capacity = new ToolCapacity(8);
  capacity.sample(false, 200);
  assert.equal(capacity.limit, 8);
  capacity.sample(false, 200);
  assert.equal(capacity.limit, 4);
  capacity.sample(true, 0);
  assert.equal(capacity.limit, 2);
  for (let i = 0; i < 10; i++) capacity.sample(false, 150);
  assert.equal(capacity.limit, 1);
  capacity.sample(false, 0);
  assert.equal(capacity.limit, 1);
  capacity.sample(false, 0);
  assert.equal(capacity.limit, 2);
  for (let i = 0; i < 20; i++) capacity.sample(false, 0);
  assert.equal(capacity.limit, 8);
});

test("a real low-memory threshold limits initial admission without blocking reads", async t => {
  const original = process.env.HARNESS_MIN_FREE_MEMORY_MB;
  t.after(() => {
    if (original === undefined) delete process.env.HARNESS_MIN_FREE_MEMORY_MB;
    else process.env.HARNESS_MIN_FREE_MEMORY_MB = original;
  });
  process.env.HARNESS_MIN_FREE_MEMORY_MB = String(Number.MAX_SAFE_INTEGER);
  const pool = new ToolPool();
  const gate = latch();
  let starts = 0;
  const jobs = Array.from({ length: 8 }, (_, i) => pool.run(request(String(i)), async () => {
    starts++;
    await gate.wait;
  }));
  await tick();
  gate.release();
  assert.equal(starts, 2);
  await Promise.all(jobs);
  assert.equal(starts, 8);
});
