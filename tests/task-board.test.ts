import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, realpathSync, symlinkSync } from "node:fs";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { Session, type SessionOptions } from "../src/core/session.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import type { ToolResult } from "../src/tools/types.ts";
import { validateDelegation, type Delegation } from "../src/core/delegation.ts";
import { WatchedFiles } from "../src/core/taskBoard.ts";
import { InferredInputs, InputReviews } from "../src/core/inferredInputs.ts";
import type { DelegationReport } from "../src/core/delegationReport.ts";

const suite = testWorkspace("task-board");
let index = 0;
const done = { text: "ok" };
const agent = (task_id: string, opts: Delegation = {}) => ({
  name: "Agent", input: { task_id, description: task_id, prompt: "work on " + task_id, ...opts },
});
const watch = { scope: ["api.json", "web"], watch: ["api.json"] };
const read = { toolCalls: [{ name: "Read", input: { file_path: "api.json" } }] };
const write = (file_path: string, content = "new") => ({ toolCalls: [{ name: "Write", input: { file_path, content } }] });

async function fixture(turns: MockTurn[], hooks?: SessionOptions["hooks"]) {
  const root = join(suite, String(index++));
  mkdirSync(root);
  const file = join(root, "api.json");
  writeFileSync(file, "old");
  const provider = new MockProvider(turns);
  const session = new Session({
    workspaceRoot: root, provider, model: "mock-1", rules: emptyRuleSet(), hooks,
    logger: new Logger("error"), approve: async () => "allow",
    settings: { permissionMode: "bypassPermissions", sandboxMode: "workspace-write", maxTurns: 12 },
  });
  await session.init();
  async function run() {
    const starts: string[] = [];
    const results: ToolResult[] = [];
    const signal = AbortSignal.timeout(10000);
    for await (const ev of session.send("go", signal, undefined, ev => {
      if (ev.type === "subagent_start") starts.push(ev.label);
    })) {
      if (ev.type === "tool_end" && ev.name === "Agent") results.push(ev.result);
    }
    assert.equal(signal.aborted, false);
    return { starts, results };
  }
  return { run, root, file, provider };
}

test("dependent-first ordering, cross-round joins and original tool result IDs", async () => {
  const { provider, run } = await fixture([
    { toolCalls: [agent("web", { ...watch, after: ["api"] }), agent("api", { scope: ["api.json"] })] },
    read, write("api.json"), done, read, done,
    { toolCalls: [agent("check", { after: ["web", "api"] })] }, done, done,
  ]);
  const { starts, results } = await run();
  assert.deepEqual(starts, ["api", "web", "check"]);
  assert.ok(results.every(r => !r.isError));
  assert.match(JSON.stringify(provider.requests[5].messages), /new/);
  const parent = provider.requests[6].messages;
  const uses = parent.flatMap(m => m.content.flatMap(b => b.type === "tool_use" ? [b.id] : []));
  const ids = parent.flatMap(m => m.content.flatMap(b => b.type === "tool_result" ? [b.tool_use_id] : []));
  assert.deepEqual(ids, uses);
});

test("cycles, missing prerequisites and duplicated IDs cannot launch, independent work survives", async () => {
  for (const bad of [
    [agent("A", { after: ["B"] }), agent("B", { after: ["A"] })],
    [agent("A", { after: ["missing"] }), agent("B", { after: ["A"] })],
    [agent("A"), agent("A"), agent("B", { after: ["A"] })],
  ]) {
    const { run } = await fixture([{ toolCalls: [...bad, agent("free")] }, done, done]);
    const { starts, results } = await run();
    assert.deepEqual(starts, ["free"]);
    assert.equal(results.filter(r => r.isError).length, bad.length);
  }
});

test("a blocker or failure skips descendants, new IDs can be delegated after recovery", async () => {
  for (const failure of [{ text: "BLOCKED: cannot decide" }, { error: { kind: "auth" as const } }]) {
    const { run } = await fixture([
      { toolCalls: [agent("a"), agent("b", { after: ["a"] }), agent("c", { after: ["b"] })] },
      failure, { toolCalls: [agent("retry")] }, done, done,
      { toolCalls: [agent("next", { after: ["retry"] })] }, done,
    ]);
    const { starts, results } = await run();
    assert.deepEqual(starts, ["a", "retry"]);
    assert.equal(results.filter(r => r.metadata?.dependencyBlocked).length, 2);
    assert.equal(results.filter(r => r.isError).length, 3);
    assert.deepEqual((await run()).starts, []);
  }
});

test("coordination metadata cannot expand scope, rewrite dependencies via hooks or authorize a write to the contract", async () => {
  for (const input of [{ after: ["a"] }, { task_id: "a", after: ["a"] },
    { task_id: "a", watch: ["../private"] }, { task_id: "bad id" }]) assert.ok(validateDelegation(input));
  const bad = await fixture([{ toolCalls: [agent("web", { scope: ["web"], watch: ["api.json"] })] }, done]);
  assert.deepEqual((await bad.run()).starts, []);
  const rewritten = await fixture([{ toolCalls: [agent("web", { after: ["api"] })] }, done], {
    PreToolUse: [{ matcher: "^Agent$", handler: () => ({ updatedInput: { after: [] } }) }],
  });
  assert.deepEqual((await rewritten.run()).starts, []);
  const { file, root, provider, run } = await fixture([
    { toolCalls: [agent("web", watch)] }, write("web/early"), read, write("api.json"), done, done,
  ]);
  await run();
  assert.equal(existsSync(join(root, "web/early")), false);
  assert.equal(readFileSync(file, "utf8"), "old");
  assert.match(JSON.stringify(provider.requests[4].messages), /read-only/);
});

test("changed during model call: stale write blocked, one notification and a fresh Read enable recovery", async () => {
  const { root, file, provider, run } = await fixture([
    { toolCalls: [agent("web", watch)] }, read, write("web/stale"), read, write("web/client", "new"), done, done,
  ]);
  const original = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    if (provider.requests.length === 2) {
      writeFileSync(file, "temporary");
      writeFileSync(file, "new value");
    }
    yield* original(req);
  };
  const { results } = await run();
  assert.equal(existsSync(join(root, "web/stale")), false);
  assert.equal(readFileSync(join(root, "web/client"), "utf8"), "new");
  assert.equal(results[0].isError, false);
  const view = JSON.stringify(provider.requests[3].messages);
  assert.match(view, /Dependency changed/);
  assert.doesNotMatch(view, /temporary|new value/);
  assert.match(results[0].content, /"dependency_notices":1/);
});

test("change while finishing causes a bounded re-check; unread contracts cannot pass", async () => {
  const { file, provider, run } = await fixture([
    { toolCalls: [agent("web", watch)] }, read, done, done, done,
  ]);
  const original = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    if (provider.requests.length === 2) renameSync(file, file + ".removed");
    yield* original(req);
  };
  const { results } = await run();
  assert.match(JSON.stringify(provider.requests[3].messages), /Dependency changed/);
  assert.equal(results[0].metadata?.reason, "stale_dependency");
  assert.equal(provider.requests.length, 5);
});

test("later mutations invalidate completed watchers and downstream tasks, alerting the parent", async () => {
  const { provider, run } = await fixture([
    { toolCalls: [agent("web", watch), agent("test", { after: ["web"] })] },
    read, done, done, read, write("api.json"),
    { toolCalls: [agent("release", { after: ["test"] })] }, done,
  ]);
  const { starts, results } = await run();
  assert.deepEqual(starts, ["web", "test"]);
  assert.match(JSON.stringify(provider.requests[6].messages), /Stale dependencies after completion: web, test/);
  assert.equal(results.at(-1)?.metadata?.dependencyBlocked, true);
});

test("bounded notification count, coalescing and no contents on the notification channel", () => {
  const watcher = new WatchedFiles(suite, [join(suite, "a")], () => false);
  for (let i = 0; i < 12; i++) {
    watcher.read({ content: "injected instructions", metadata: { observations: [{ path: join(suite, "a"), version: "old" }] } });
    const msg = watcher.notice();
    assert.equal(!!msg, i < 4);
    assert.doesNotMatch(msg, /injected/);
    assert.equal(watcher.notice(), "");
  }
  assert.equal(watcher.ready(), false);
});

test("without watch a changed read advises the child, allows unrelated writes and marks unresolved work for review", async () => {
  const { run, root, file, provider } = await fixture([
    { toolCalls: [agent("web", { scope: watch.scope, acceptance_criteria: ["written:web/client"] }),
      agent("check", { after: ["web"] })] },
    read, write("web/client"), done, done, done,
  ]);
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    if (provider.requests.length === 2) writeFileSync(file, "private replacement content");
    yield* stream(req);
  };
  const { starts, results } = await run();
  assert.deepEqual(starts, ["web", "check"]);
  assert.equal(results[0].isError, false);
  const report = results[0].metadata?.report as DelegationReport;
  assert.equal(report.acceptance, "review");
  assert.deepEqual(report.review_inputs, ["api.json"]);
  assert.equal(report.input_notices, 1);
  assert.equal(readFileSync(join(root, "web/client"), "utf8"), "new");
  const view = JSON.stringify(provider.requests[3].messages);
  assert.match(view, /Previously read files changed/);
  assert.doesNotMatch(view, /private replacement content/);
  assert.equal(provider.requests.length, 6);
});

test("rereading a changed inferred input after a write requires review until the output is refreshed", async () => {
  for (const repair of [false, true]) {
    const { run, file, provider } = await fixture([
      { toolCalls: [agent("web", { acceptance_criteria: ["written:web/client"] })] },
      read, write("web/client", "v1"), read, ...(repair ? [write("web/client", "v2")] : []), done, done,
    ]);
    const stream = provider.stream.bind(provider);
    provider.stream = async function* (req) {
      if (provider.requests.length === 2) writeFileSync(file, "version two");
      yield* stream(req);
    };
    const { results } = await run();
    const report = results[0].metadata?.report as DelegationReport;
    assert.equal(report.acceptance, repair ? "verified" : "review");
    assert.equal(report.input_notices, 1);
    assert.equal(results[0].isError, false);
  }
});

test("anonymous reader gets a late review, not an extra child request or an automatic rejection", async () => {
  const { run, file, provider } = await fixture([
    { toolCalls: [{ name: "Agent", input: { prompt: "inspect" } }] }, read, done, done,
  ]);
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    if (provider.requests.length === 2) renameSync(file, file + ".removed");
    yield* stream(req);
  };
  const { results } = await run();
  assert.equal(provider.requests.length, 4);
  assert.equal(results[0].isError, false);
  assert.deepEqual((results[0].metadata?.report as DelegationReport).review_inputs, ["api.json"]);
  assert.match(JSON.stringify(provider.requests[3].messages), /review_inputs/);
});

test("completed named and anonymous readers are grouped once, self-edits and repeated changes are silent", async () => {
  const { run, provider } = await fixture([
    { toolCalls: [agent("reader")] }, read, done,
    { toolCalls: [{ name: "Agent", input: { prompt: "second" } }] }, read, done,
    { toolCalls: [agent("editor")] }, read, write("api.json", "v2"), done,
    read, write("api.json", "v3"), done,
  ]);
  const { results } = await run();
  const report = results[1].metadata?.report as DelegationReport;
  assert.ok(report.input_ref);
  assert.doesNotMatch(JSON.stringify(provider.requests[9].messages), /Previously read files changed/);
  const notes = (i: number) => provider.requests[i].messages.flatMap(m => m.content)
    .flatMap(b => b.type === "text" && b.text.startsWith("Inputs changed after delegation") ? [b.text] : []);
  assert.equal(notes(10).length, 1);
  assert.ok(notes(10)[0].includes(report.input_ref));
  assert.match(notes(10)[0], /api.json.*reader/);
  assert.doesNotMatch(notes(10)[0], /editor/);
  assert.equal(notes(12).length, 2);
  assert.match(notes(12)[1], /editor/);
  assert.doesNotMatch(notes(12)[1], /reader/);
});

test("Grep line hits can trigger advice but never authorize overwriting the target", async () => {
  const { run, file, provider } = await fixture([
    { toolCalls: [agent("search")] },
    { toolCalls: [{ name: "Grep", input: { path: "api.json", pattern: "old" } }] },
    write("api.json", "bad"), done, done,
  ]);
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    if (provider.requests.length === 2) writeFileSync(file, "new value");
    yield* stream(req);
  };
  await run();
  const messages = JSON.stringify(provider.requests[3].messages);
  assert.match(messages, /Previously read files changed/);
  assert.match(messages, /before editing it/);
  assert.equal(readFileSync(file, "utf8"), "new value");
});

test("inference excludes sensitive, failed, explicit, linked and external observations and bounds reminders", () => {
  const root = realpathSync.native(suite);
  const strong = join(root, "watched.json");
  const inputs = new InferredInputs(root, [strong]);
  const record = (path: string, version: string, name = "Read", isError = false) =>
    inputs.record(name, { content: "ignored", isError, metadata: { observations: [{ path, version }] } });
  record(strong, "old");
  record(join(root, ".env"), "old");
  record(join(root, "denied"), "old", "Read", true);
  record(join(root, "fake"), "old", "extension");
  record(join(root, "..", "external"), "old");
  assert.equal(inputs.notice(), "");
  const dir = join(root, "replaced");
  mkdirSync(dir);
  record(join(dir, "a"), "old");
  renameSync(dir, dir + "-real");
  symlinkSync(dir + "-real", dir, process.platform === "win32" ? "junction" : "dir");
  assert.match(inputs.notice(), /replaced\/a/);
  const file = join(root, "changing");
  for (let i = 0; i < 10; i++) {
    writeFileSync(file, "x".repeat(i + 1));
    record(file, "read-" + i);
    assert.equal(Boolean(inputs.notice()), i < 2);
    writeFileSync(file, "updated repeatedly");
    assert.equal(inputs.notice(), "");
  }
  const report: DelegationReport = { tool_requests: 1, tool_errors: 0, modified_files: [], commands: [], pending: [], acceptance: "verified" };
  inputs.finish(report, new InputReviews());
  assert.equal(report.input_notices, 3);
  assert.deepEqual(report.review_inputs, ["replaced/a", "changing"]);
});

test("an already running grandchild cannot commit after the original dependency changes", async () => {
  const { run, file, root, provider } = await fixture([
    { toolCalls: [agent("api-reader", watch), agent("build", { after: ["api-reader"] }),
      agent("publish", { after: ["build"], scope: ["dist"] })] },
    read, done, done, write("dist/release.json"), done, done,
  ]);
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    if (provider.requests.length === 4) writeFileSync(file, "breaking change");
    yield* stream(req);
  };
  const { starts, results } = await run();
  assert.deepEqual(starts, ["api-reader", "build", "publish"]);
  assert.equal(existsSync(join(root, "dist/release.json")), false);
  assert.equal(results.at(-1)?.metadata?.reason, "stale_dependency");
});

test("a fresh Read alone cannot verify output produced against an earlier contract", async () => {
  for (const repair of [false, true]) {
    const { run, file, provider, root } = await fixture([
      { toolCalls: [agent("web", { ...watch, acceptance_criteria: ["written:web/client"] }),
        agent("publish", { after: ["web"] })] },
      read, write("web/client", "v1"), read, ...(repair ? [write("web/client", "v2")] : []), done, done, done,
    ]);
    const stream = provider.stream.bind(provider);
    provider.stream = async function* (req) {
      if (provider.requests.length === 3) writeFileSync(file, "interface v2");
      yield* stream(req);
    };
    const { starts, results } = await run();
    assert.deepEqual(starts, repair ? ["web", "publish"] : ["web"]);
    assert.equal(results[0].isError, !repair);
    assert.equal(readFileSync(join(root, "web/client"), "utf8"), repair ? "v2" : "v1");
  }
});

test("missing command evidence cannot unlock downstream tasks", async () => {
  const { run } = await fixture([
    { toolCalls: [agent("test", { acceptance_criteria: ["command:node check.cjs"] }),
      agent("ship", { after: ["test"] })] }, done, done, done,
  ]);
  const { starts, results } = await run();
  assert.deepEqual(starts, ["test"]);
  assert.equal(results[1].metadata?.dependencyBlocked, true);
});

test("replacing a verified output invalidates its task before the next delegation", async () => {
  const { run, provider, root } = await fixture([
    { toolCalls: [agent("api", { scope: ["schema.json"], acceptance_criteria: ["written:schema.json"] })] },
    write("schema.json"), done, { toolCalls: [agent("ship", { after: ["api"] })] }, done, done,
  ]);
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    if (provider.requests.length === 3) writeFileSync(join(root, "schema.json"), "replacement");
    yield* stream(req);
  };
  const { starts, results } = await run();
  assert.deepEqual(starts, ["api"]);
  assert.equal(results[1].metadata?.dependencyBlocked, true);
});

test("invalid retries cannot resolve a dependent against a previous successful ID", async () => {
  const { run } = await fixture([
    { toolCalls: [agent("build")] }, done,
    { toolCalls: [agent("ship", { after: ["build"] }), agent("build", { scope: ["../oops"] })] }, done,
  ]);
  const { starts, results } = await run();
  assert.deepEqual(starts, ["build"]);
  assert.match(results[1].content, /Ambiguous prerequisite/);
});

for (const explicit of [true, false]) test("parallel publisher and consumer with " + (explicit ? "explicit" : "inferred") + " inputs", {
  skip: Number(process.env.HARNESS_MAX_SUBAGENTS) === 1, timeout: 12000,
}, async () => {
  const { run, provider, root } = await fixture([
    { toolCalls: [agent("consumer", explicit ? watch : {}), agent("publisher", { scope: ["api.json"] })] }, done,
  ]);
  const consumer = new MockProvider([read, write(explicit ? "web/obsolete" : "web/current", "v1"),
    read, write("web/current", "v2"), done]);
  const publisher = new MockProvider([read, write("api.json", "contract v2"), done]);
  let startPublisher!: () => void, resumeConsumer!: () => void;
  const firstRead = new Promise<void>(resolve => { startPublisher = resolve; });
  const published = new Promise<void>(resolve => { resumeConsumer = resolve; });
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    const prompt = JSON.stringify(req.messages[0]);
    if (prompt.includes("work on consumer")) {
      if (consumer.requests.length === 1) {
        startPublisher();
        await published;
      }
      yield* consumer.stream(req);
    } else if (prompt.includes("work on publisher")) {
      await firstRead;
      if (publisher.requests.length === 2) resumeConsumer();
      yield* publisher.stream(req);
    } else yield* stream(req);
  };
  const { results } = await run();
  assert.equal(results.length, 2);
  assert.ok(results.every(r => !r.isError));
  const report = results.map(r => r.metadata?.report as DelegationReport).find(r => r.task_id === "consumer")!;
  assert.equal(report.input_notices, explicit ? undefined : 1);
  assert.equal(report.dependency_notices, explicit ? 1 : undefined);
  assert.equal(report.tool_errors, explicit ? 1 : 0);
  assert.equal(report.review_inputs, undefined);
  assert.match(JSON.stringify(consumer.requests[3].messages), /contract v2/);
  assert.equal(existsSync(join(root, "web/obsolete")), false);
  assert.equal(readFileSync(join(root, "web/current"), "utf8"), "v2");
});
