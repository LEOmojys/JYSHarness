import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, renameSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { MockProvider, type MockToolCall } from "../src/providers/mock.ts";
import { queryLoop, type QueryParams } from "../src/core/query.ts";
import { toolPool } from "../src/core/toolPool.ts";
import { checkObservation, collectWriteGroup, writeTarget } from "../src/core/toolSchedule.ts";
import { CheckpointStore } from "../src/core/checkpoints.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { runHooks } from "../src/hooks/hooks.ts";
import { ReadTool, WriteTool, EditTool } from "../src/tools/fsTools.ts";
import { BashTool } from "../src/tools/shell.ts";
import { executeCall, partitionCalls, prepareCall, ToolRegistry } from "../src/tools/registry.ts";
import { validateAgainstSchema, type Tool, type ToolContext, type ToolResult } from "../src/tools/types.ts";
import { Logger } from "../src/util/log.ts";

const logger = new Logger("error");
function context(cwd = process.cwd()): ToolContext {
  return {
    cwd, workspaceRoot: cwd, sandbox: { mode: "workspace-write", workspaceRoot: cwd },
    signal: new AbortController().signal, logger, depth: 0
  };
}
function fixture(t: import("node:test").TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "jys-tool-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
const read = { name: "Read", input: { file_path: "a.txt" } };
const write = { name: "Write", input: { file_path: "a.txt", content: "new" } };
const edit = { name: "Edit", input: { file_path: "a.txt", old_string: "old", new_string: "new" } };
function prepare(tool: Tool, input = {} as Record<string, unknown>) {
  return prepareCall(new ToolRegistry().register(tool), { id: "1", name: tool.name, input });
}
async function batch(cwd: string, toolCalls: MockToolCall[], hooks: QueryParams["hooks"] = {}, extra: Tool[] = [],
  provider = new MockProvider([{ toolCalls }, { text: "done" }]), sessionId = "batch",
  onEnd?: (result: ToolResult) => void) {
  const preloadedToolMap = new Map([ReadTool, WriteTool, EditTool, ...extra].map(tool => [tool.name, tool]));
  const tools = [...preloadedToolMap.values()];
  const results: ToolResult[] = [];
  let reason;
  const ctx = context(cwd);
  for await (const e of queryLoop({
    provider, tools, preloadedToolMap,
    model: provider.model, logger, sessionId, systemPrompt: "test", maxTurns: 3, maxTokens: 1000,
    permission: { mode: "acceptEdits", rules: emptyRuleSet(), workspaceRoot: cwd, sandboxMode: "workspace-write" },
    approve: async () => "allow", toolContext: ctx, signal: ctx.signal, hooks,
    messages: [{ role: "user", content: [{ type: "text", text: "test" }] }],
  })) {
    if (e.type === "tool_end") { results.push(e.result); onEnd?.(e.result); }
    if (e.type === "done") reason = e.reason;
  }
  return { results, reason, messages: provider.requests[1]?.messages ?? [] };
}

test("a duplicate ID in the same response fails before any mutation", async t => {
  const root = fixture(t);
  const provider = new MockProvider([{ toolCalls: [write, write] }]);
  const stream = provider.stream.bind(provider);
  provider.stream = async function*(req) {
    for await (const e of stream(req)) {
      if (e.type === "done") for (const b of e.message.content) if (b.type === "tool_use") b.id = "same";
      yield e;
    }
  };
  const { reason } = await batch(root, [], {}, [], provider);
  assert.equal(reason, "model_error");
  assert.deepEqual(readdirSync(root), []);
});

test("a serial command is a barrier even when followed by independent writes", () => {
  const calls = [prepare(BashTool, { command: "npm test" }), prepare(WriteTool, write.input),
  prepare(WriteTool, { file_path: "b.txt", content: "" }), prepare(EditTool, edit.input)];
  const batches = partitionCalls(calls);
  assert.equal(collectWriteGroup(batches, 0, process.cwd(), 4).endIndex, 0);
  assert.equal(collectWriteGroup(batches, 1, process.cwd(), 4).endIndex, 2);
  assert.equal(BashTool.isConcurrencySafe({ command: "Write-Output data | node transform.js" }), false);
  assert.equal(BashTool.isConcurrencySafe({ command: "git status", run_in_background: true }), false);
});

test("a large read batch is bounded and deduplicated, with results in original order", async t => {
  const root = fixture(t);
  let active = 0, peak = 0, calls = 0;
  const reader: Tool = {
    name: "ParallelRead", description: "test", inputSchema: { type: "object" },
    isReadOnly: true, isConcurrencySafe: () => true,
    async call(input) {
      calls++;
      peak = Math.max(peak, ++active);
      await delay(input.n === 0 ? 25 : 5);
      active--;
      return { content: String(input.n) };
    },
  };
  const requests = Array.from({ length: 20 }, (_, n) => ({ name: reader.name, input: { n: n % 15 } }));
  const { messages, results } = await batch(root, requests, {}, [reader]);
  assert.equal(calls, 15);
  assert.equal(peak, 8);
  assert.equal(results.filter(r => r.metadata?.dedupedFrom).length, 5);
  const blocks = messages.flatMap(m => m.content).filter(c => c.type === "tool_result");
  assert.deepEqual(blocks.map(b => b.content), requests.map(r => String(r.input.n)));
});

test("a fast tool and its duplicate surface before a blocked sibling, with one ordered model batch", async t => {
  const root = fixture(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let slowFinished = false, calls = 0;
  const reader: Tool = {
    name: "ProgressRead", description: "test", inputSchema: { type: "object" },
    isReadOnly: true, isConcurrencySafe: () => true,
    async call(input) {
      calls++;
      if (input.slow) { await gate; slowFinished = true; }
      return { content: input.slow ? "slow" : "fast" };
    },
  };
  const toolCalls = [true, false, false].map(slow => ({ name: reader.name, input: { slow } }));
  const provider = new MockProvider([{ toolCalls }, { text: "done" }]);
  const timer = setTimeout(release, 5000);
  t.after(() => clearTimeout(timer));
  const { results, messages } = await batch(root, toolCalls, {}, [reader], provider, "progress", r => {
    if (r.content !== "fast") return;
    assert.equal(slowFinished, false);
    assert.equal(provider.requests.length, 1);
    if (r.metadata?.dedupedFrom) release();
  });
  assert.equal(calls, 2);
  assert.deepEqual(results.map(r => r.content), ["fast", "fast", "slow"]);
  assert.deepEqual(messages.flatMap(m => m.content).filter(b => b.type === "tool_result").map(b => b.content),
    ["slow", "fast", "fast"]);
});

test("ten concurrent query loops share a process limit and preserve all 80 real file reads", async t => {
  const root = fixture(t);
  let active = 0, peak = 0, completed = 0;
  const measured: Tool = {
    ...ReadTool,
    async call(input, ctx) {
      peak = Math.max(peak, ++active);
      try {
        const result = await ReadTool.call(input, ctx);
        if (!result.isError) completed++;
        return result;
      } finally { active--; }
    },
  };
  await Promise.all(Array.from({ length: 10 }, async (_, owner) => {
    const requests = Array.from({ length: 8 }, (_, i) => {
      const file_path = `fixture-${owner}-${i}.txt`;
      writeFileSync(join(root, file_path), file_path);
      return { name: "Read", input: { file_path } };
    });
    const { messages } = await batch(root, requests, {}, [measured], undefined, "owner-" + owner);
    const blocks = messages.flatMap(m => m.content).filter(c => c.type === "tool_result");
    assert.equal(blocks.length, requests.length);
    blocks.forEach((b, i) => assert.ok(b.content.includes(requests[i]!.input.file_path)));
  }));
  t.diagnostic(`peak=${peak}, completed=${completed}`);
  assert.equal(completed, 80);
  assert.ok(peak > 0 && peak <= 8);
});

test("Windows case variants of a new file are a single target", { skip: process.platform !== "win32" }, () => {
  const calls = [prepare(WriteTool, write.input), prepare(WriteTool, { file_path: "A.TXT", content: "" })];
  assert.equal(collectWriteGroup(partitionCalls(calls), 0, process.cwd(), 4).endIndex, 0);
});

test("typed nulls and inherited properties cannot satisfy tool input constraints", () => {
  assert.match(prepare(WriteTool, { file_path: "a", content: null }).validationError ?? "", /string/);
  assert.match(validateAgainstSchema({ type: "object", required: ["constructor"] }, {}) ?? "", /missing/);
  assert.match(validateAgainstSchema({ type: "object", additionalProperties: false }, { constructor: 1 }) ?? "", /unexpected/);
  assert.match(validateAgainstSchema({ type: "object", properties: { x: { type: "array", items: { type: "number" } } } }, { x: [null] }) ?? "", /number/);
  assert.equal(validateAgainstSchema({ type: "object", properties: { x: { type: ["string", "null"] } } }, { x: null }), null);
});

test("a hook cannot mutate approved arguments in place, null updates cannot erase files", async t => {
  const root = fixture(t);
  writeFileSync(join(root, "a.txt"), "old");
  const { results } = await batch(root, [read, write], {
    PreToolUse: [{
      matcher: "Write", handler: p => {
        p.toolInput!.file_path = "else.txt";
        return { updatedInput: { content: null } };
      }
    }]
  });
  assert.equal(results.filter(r => r.isError).length, 1);
  assert.deepEqual(readdirSync(root), ["a.txt"]);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "old");
  assert.equal(write.input.file_path, "a.txt");
});

test("a post-read hook change is not an observed version and cannot be overwritten", async t => {
  const root = fixture(t);
  const file = join(root, "a.txt");
  writeFileSync(file, "old");
  const { results } = await batch(root, [read, write], { PostToolUse: [{ matcher: "Read", handler: () => writeFileSync(file, "changed") }] });
  assert.match(results[1].content, /changed since/);
  assert.equal(readFileSync(file, "utf8"), "changed");
});

test("same size and mtime replacement invalidates the read cache", async t => {
  const root = fixture(t), file = join(root, "a.txt"), tmp = join(root, "b.txt");
  for (const path of [file, tmp]) {
    writeFileSync(path, path === file ? "old" : "new");
    utimesSync(path, 100000, 100000);
  }
  await ReadTool.call(read.input, context(root));
  renameSync(tmp, file);
  assert.match((await ReadTool.call(read.input, context(root))).content, /new/);
});

test("two sessions editing the same version serialize and reject the stale writer", async t => {
  const root = fixture(t);
  writeFileSync(join(root, "a.txt"), "old");
  let release!: () => void;
  const bothRead = new Promise<void>(resolve => { release = resolve; });
  let reads = 0, active = 0, peak = 0;
  const writer: Tool = { ...WriteTool, async call(input, ctx) {
    peak = Math.max(peak, ++active);
    try { return await WriteTool.call(input, ctx); }
    finally { active--; }
  } };
  const owners = ["left", "right"];
  const runs = await Promise.all(owners.map(content => {
    const provider = new MockProvider([
      { toolCalls: [read] },
      { toolCalls: [{ name: "Write", input: { file_path: "./a.txt", content } }] },
      { text: "done" },
    ]);
    const stream = provider.stream.bind(provider);
    provider.stream = async function*(req) {
      // Wait between turns, without holding either session's execution slot.
      if (provider.requests.length === 1) {
        if (++reads === 2) release();
        await bothRead;
      }
      yield* stream(req);
    };
    return batch(root, [], {}, [writer], provider, content);
  }));
  const writes = runs.map(run => run.results[1]!);
  assert.equal(peak, 1);
  assert.equal(writes.filter(r => r.metadata?.observationBlocked).length, 1);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), owners[writes.findIndex(r => !r.isError)]);
});

test("a queued query checks permission again before writing", async t => {
  const root = fixture(t);
  let revoked = false, checked = 0;
  const writer: Tool = { ...WriteTool, toolCheck() {
    checked++;
    return revoked ? { behavior: "deny", reason: "tool_check_deny", message: "revoked" } : null;
  } };
  const target = writeTarget(prepare(writer, write.input), root);
  let run!: ReturnType<typeof batch>;
  await toolPool.run({ owner: "first", name: "Write", target, signal: t.signal }, async () => {
    run = batch(root, [write], {}, [writer]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(checked > 0);
    revoked = true;
  });
  const { results } = await run;
  assert.equal(results[0]!.metadata?.permissionChanged, true);
  assert.deepEqual(readdirSync(root), []);
});

test("two writers starting from one version leave one undoable edit and no temp files", async t => {
  const root = fixture(t);
  const file = join(root, "a.txt");
  writeFileSync(file, "old");
  const ctx = context(root);
  ctx.checkpoints = new CheckpointStore();
  const initial = await ReadTool.call(read.input, ctx);
  const [obs] = initial.metadata!.observations as { path: string; version: string }[];
  const versions = new Map([[obs.path, obs.version]]);
  ctx.checkFileVersion = (path, version) => checkObservation(versions, path, version);
  const results = await Promise.all(["left", "right"].map(content =>
    executeCall(prepare(WriteTool, { ...write.input, content }), ctx)));
  assert.equal(results.filter(r => !r.isError).length, 1);
  assert.match(results.find(r => r.isError)!.content, /changed/);
  assert.deepEqual(readdirSync(root), ["a.txt"]);
  assert.equal(ctx.checkpoints.depth(), 1);
  ctx.checkpoints.undoLast();
  assert.equal(readFileSync(file, "utf8"), "old");
});

test("a job can create then edit the same file, and independent targets remain separate", async t => {
  const root = fixture(t);
  const { results } = await batch(root, [
    { ...write, input: { ...write.input, content: "old" } },
    { ...write, input: { ...write.input, file_path: "b.txt", content: "other" } },
    edit,
  ]);
  assert.ok(results.every(r => !r.isError), JSON.stringify(results));
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "new");
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "other");
});

test("a permission change before rename leaves the old version and no temporary file", async t => {
  const root = fixture(t);
  const file = join(root, "a.txt");
  writeFileSync(file, "old");
  const ctx = context(root);
  ctx.checkpoints = new CheckpointStore();
  let checked = 0;
  ctx.checkApproval = () => ++checked === 1;
  const result = await executeCall(prepare(EditTool, edit.input), ctx);
  assert.equal(result.isError, true);
  assert.equal(ctx.checkpoints.depth(), 0);
  assert.equal(readFileSync(file, "utf8"), "old");
  assert.deepEqual(readdirSync(root), ["a.txt"]);
});

test("no-op writes do not consume an undo step", async t => {
  const root = fixture(t);
  const ctx = context(root);
  ctx.checkpoints = new CheckpointStore();
  for (let i = 0; i < 2; i++) {
    assert.ok(!(await executeCall(prepare(WriteTool, write.input), ctx)).isError);
  }
  assert.equal(ctx.checkpoints.depth(), 1);
  ctx.checkpoints.undoLast();
  assert.deepEqual(readdirSync(root), []);
});

test("replace_all cannot amplify a small edit beyond the editing limit", async t => {
  const root = fixture(t);
  writeFileSync(join(root, "a.txt"), "a".repeat(5001));
  const result = await EditTool.call({ file_path: "a.txt", old_string: "a", new_string: "x".repeat(1000), replace_all: true }, context(root));
  assert.equal(result.isError, true);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a".repeat(5001));
});

test("an invalid sibling does not reorder tool results or interrupt the batch", async t => {
  const root = fixture(t);
  const broken: Tool = { ...ReadTool, name: "Broken", validate() { throw Error("bad validator") } };
  const { messages } = await batch(root, [write, { ...read, name: "Broken" }, read], {}, [broken]);
  const requests = messages.flatMap(m => m.content).filter(c => c.type === "tool_use");
  const results = messages.flatMap(m => m.content).filter(c => c.type === "tool_result");
  assert.deepEqual(results.map(c => c.tool_use_id), requests.map(c => c.id));
  assert.deepEqual(results.map(c => !!c.is_error), [false, true, false]);
  assert.match(results[2].content, /new/);
});

test("cancellation during backoff stops retries and rejects pre-aborted work", async () => {
  const ac = new AbortController();
  let calls = 0;
  const tool: Tool = { ...ReadTool, retries: 2, async call() { calls++; return { content: "failed", isError: true } } };
  const call = prepare(tool, read.input);
  const ctx = { ...context(), signal: ac.signal };
  const pending = executeCall(call, ctx);
  await delay(15); ac.abort();
  const result = await pending;
  await executeCall(call, ctx);
  assert.equal(calls, 1);
  assert.match(result.content, /abort|cancel/i);
});

test("the retry rechecks permission and does not reuse an expired approval", async () => {
  let calls = 0;
  const tool: Tool = { ...ReadTool, retries: 1, async call() { calls++; return { content: "failed", isError: true } } };
  const call = prepare(tool, read.input);
  call.checkApproval = () => calls === 0;
  assert.equal((await executeCall(call, context())).isError, true);
  assert.equal(calls, 1);
});

test("an unresponsive read stops waiting on cancellation with or without a deadline", async () => {
  for (const timeoutMs of [1200, undefined]) {
    const ac = new AbortController();
    const tool: Tool = { ...ReadTool, timeoutMs, async call() { return new Promise(() => { }) } };
    const pending = executeCall(prepare(tool, read.input), { ...context(), signal: ac.signal });
    ac.abort();
    assert.match((await pending).content, /abort|cancel/i);
  }
});

test("pre-tool handlers have a deadline and cancelled hooks never start", async () => {
  const payload = { event: "PreToolUse" as const, cwd: process.cwd(), sessionId: "test" };
  const opts = { cwd: process.cwd(), logger };
  const result = await runHooks([{ timeoutMs: 100, handler: async () => { await delay(220); return { decision: "allow" } } }], payload, opts);
  assert.equal(result.decision, "deny");
  let ran = false;
  await runHooks([{ handler: () => { ran = true } }], payload, { ...opts, signal: AbortSignal.abort() });
  assert.equal(ran, false);
});
