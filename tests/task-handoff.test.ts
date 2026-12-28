import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { Session, type SessionOptions } from "../src/core/session.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import type { ToolResult } from "../src/tools/types.ts";
import type { DelegationReport } from "../src/core/delegationReport.ts";
import { DelegationTurn } from "../src/core/delegationTurn.ts";
import { interruptedResults } from "../src/core/taskHandoff.ts";
import type { Message } from "../src/core/types.ts";
import { versions } from "../src/core/inferredInputs.ts";
import { validateDelegation, type Delegation } from "../src/core/delegation.ts";

const suite = testWorkspace("task-handoff");
let index = 0;
const done = { text: "ok" };
const task = { task_id: "api", scope: ["out"], acceptance_criteria: ["written:out/a", "written:out/b"] };
const agent = (opts: Delegation) => ({ name: "Agent", input: { description: opts.task_id, prompt: "work", ...opts } });
const batch = (opts: Delegation) => ({ toolCalls: [agent(opts), agent({ task_id: "web", after: ["api"] })] });
const write = (file_path: string, content = "data") => ({ name: "Write", input: { file_path, content } });
const read = (file_path: string) => ({ name: "Read", input: { file_path } });
const page = (offset = 0, task_id = "api") => ({ name: "ReadHandoff", input: { task_id, offset } });
const a = { toolCalls: [write("out/a", "private-first-attempt")] };
const b = { toolCalls: [write("out/b")] };
const command = "node --test --test-isolation=none login.test.cjs";
const bash = { name: "Bash", input: { command } };
const contract = { task_id: "api", recover: true, acceptance_criteria: ["written:login.json", "command:" + command] };
const red = { toolCalls: [write("login.json", '{"timeoutMs":60}'), bash] };
const inspect = { toolCalls: [read("login.json"), read("login.test.cjs")] };
const green = { toolCalls: [write("login.json", '{"timeoutMs":60000}'), bash] };

async function fixture(turns: MockTurn[], hooks?: SessionOptions["hooks"], subagentMaxTurns = 25) {
  const root = join(suite, String(index++));
  mkdirSync(root);
  const provider = new MockProvider(turns);
  const session = new Session({
    workspaceRoot: root, provider, model: provider.model, rules: emptyRuleSet(), hooks,
    logger: new Logger("error"), approve: async () => "allow",
    settings: { permissionMode: "bypassPermissions", sandboxMode: "workspace-write", maxTurns: 12, subagentMaxTurns },
  });
  await session.init();
  async function run(onStart?: (label: string) => void) {
    const starts: string[] = [];
    const results: ToolResult[] = [];
    for await (const ev of session.send("go", AbortSignal.timeout(60000), undefined, ev => {
      if (ev.type === "subagent_start") { starts.push(ev.label); onStart?.(ev.label); }
    })) if (ev.type === "tool_end") results.push(ev.result);
    return { starts, results, report: results[0]?.metadata?.report as DelegationReport };
  }
  writeFileSync(join(root, "login.test.cjs"),
    'require("node:test")("login timeout",()=>require("node:assert/strict").equal(require("./login.json").timeoutMs,60000));');
  return { run, root, provider, session };
}

test("handoff: preserve the first file but hold successors without content evidence", async () => {
  const { run, root, provider } = await fixture([
    { toolCalls: [agent({ task_id: "free" })] }, done,
    batch(task), a, done, { toolCalls: [page()] }, b, done, done, done,
  ]);
  const { starts, results } = await run();
  assert.deepEqual(starts, ["free", "api", "api (2/2)"]);
  const report = results[1].metadata?.report as DelegationReport;
  assert.equal(report.handoff?.recovery, "recovered");
  assert.equal(report.acceptance, "review");
  assert.deepEqual(report.review_outputs, ["out/a", "out/b"]);
  assert.equal(results[2].metadata?.dependencyBlocked, true);
  assert.deepEqual(report.verified, task.acceptance_criteria);
  assert.deepEqual(report.handoff?.failures.map(f => f.reason), ["acceptance_failed"]);
  assert.equal(readFileSync(join(root, "out/a"), "utf8"), "private-first-attempt");
  assert.equal(readFileSync(join(root, "out/b"), "utf8"), "data");
  assert.equal(provider.requests[5].messages.length, 1);
  assert.doesNotMatch(JSON.stringify(provider.requests[6].messages), /private-first-attempt/);
  assert.match(JSON.stringify(provider.requests[6].messages), /written/);
  assert.match(results[1].content, /Dependents blocked/);
});

const shipping = { ...task, acceptance_criteria: [
  "written:out/api.json", "written:out/client.json",
  'json:out/api.json {"freeFrom":100}', 'json:out/client.json {"freeFrom":100}',
] };
const config = (name: string, value: unknown) => ({ toolCalls: [
  write("out/" + name + ".json", JSON.stringify({ freeFrom: value, currency: "CNY" })),
] });

test("handoff: compare both delivered versions to the expected value; never copy a bad proposal", async () => {
  for (const [first, second] of [[200, 200], [100, 200], [100, "100"], [100, 100]]) {
    const { run, root } = await fixture([batch(shipping), config("api", first), done,
      ...(first === 100 ? [config("client", second), done] : []), done, done]);
    const { starts, report, results } = await run();
    const passed = first === 100 && second === 100;
    assert.equal(starts.includes("api (2/2)"), first === 100);
    assert.equal(existsSync(join(root, "out/client.json")), first === 100);
    assert.equal(starts.includes("web"), passed);
    assert.equal(report.acceptance, passed ? "verified" : "failed");
    if (passed) assert.deepEqual(report.verified, shipping.acceptance_criteria);
    else assert.equal(results[1].metadata?.dependencyBlocked, true);
  }
});

test("handoff: reject malformed, sensitive or unbound criteria and stale committed snapshots", async () => {
  const { session, provider } = await fixture([]);
  for (const criterion of ['json:out/z.json {"x":1}', 'json:out/api.json {}', 'json:out/api.json {"x":[]}',
    'json:out/api.json {"password":"test"}', 'json:out/api.json {oops}']) {
    const result = await session.runSubagent("work", 1, { acceptance_criteria: ["written:out/api.json", criterion] });
    assert.equal(result.reason, "invalid_scope");
  }
  assert.equal(provider.requests.length, 0);
  const { run } = await fixture([batch(shipping), config("api", 100), { toolCalls: [read("out/api.json")] },
    { toolCalls: [write("out/api.json", "{invalid")] }, done, done]);
  assert.deepEqual((await run()).starts, ["api"]);
});

test("handoff: crash hints require the same call, task and declared ordinary output", async () => {
  const { root, session } = await fixture([]);
  const last: Message = { role: "assistant", content: [
    { type: "tool_use", id: "one", name: "Agent", input: { task_id: "api",
      acceptance_criteria: ["written:login.test.cjs", "written:.env", "written:../outside"] } },
    { type: "tool_use", id: "two", name: "Bash", input: { command: "do not replay" } },
  ] };
  const version = versions(root)(join(root, "login.test.cjs"))!;
  const record = { call: "one", task: "api", files: ["login.test.cjs", ".env", "../outside", "unrelated"].map(path => ({ path, version })) };
  assert.equal(interruptedResults(root, last, [{ ...record, call: "two" }]), undefined);
  assert.equal(interruptedResults(root, last, [{ ...record, task: "other" }]), undefined);
  const restored = interruptedResults(root, last, [record])!;
  assert.deepEqual(restored.map(r => [r.tool_use_id, r.is_error]), [["one", true], ["two", true]]);
  assert.match(restored[0].content, /"current":true/);
  assert.doesNotMatch(JSON.stringify(restored), /outside|\.env|unrelated|do not replay/);
  const { store, sessionId } = session;
  await store.append(sessionId, last);
  await store.appendHandoff(sessionId, record);
  assert.equal((await store.load(sessionId)).interrupted?.length, 1);
  await session.replaceMessages([last]);
  assert.equal((await store.load(sessionId)).interrupted, undefined);
  await store.appendHandoff(sessionId, record);
  session.clear();
  await session.flushPersist();
  assert.equal((await store.load(sessionId)).interrupted, undefined);
});

test("handoff: checking only the inherited file does not certify the new output", async () => {
  const { run } = await fixture([batch({ ...shipping, acceptance_criteria: shipping.acceptance_criteria.slice(0, 3) }),
    config("api", 100), done, config("client", 200), done, done]);
  const { report, results } = await run();
  assert.equal(report.acceptance, "review");
  assert.deepEqual(report.review_outputs, ["out/client.json"]);
  assert.equal(results[1].metadata?.dependencyBlocked, true);
});

test("handoff: refusal, disabled recovery, exhausted capacity and cancellation never retry", async () => {
  assert.ok(validateDelegation({ recover: true }));
  for (const mode of ["deny", "disabled", "limit", "aborted", "cancel", "budget"]) {
    const stop = new AbortController();
    const { session, provider } = await fixture([a, ...(mode === "deny" ? [b] : []), done, b, done],
      { PreToolUse: [{ handler: ({ toolInput }) => {
        if (mode === "cancel") stop.abort();
        if (mode === "deny" && toolInput?.file_path === "out/b") return { decision: "deny" };
        return {};
      } }] });
    const turn = new DelegationTurn({ maxDelegations: mode === "limit" ? 1 : 8 }, {});
    if (mode === "budget") {
      const stream = provider.stream.bind(provider);
      provider.stream = async function* (req) {
        yield* stream(req);
        if (provider.requests.length === 2) turn.budget.available = () => 0;
      };
    }
    const outcome = await session.runSubagent("work", 1, { ...task, recover: mode === "disabled" ? false : undefined },
      mode === "aborted" ? AbortSignal.abort() : stop.signal, undefined, turn);
    assert.ok(!outcome.ok);
    assert.ok(!provider.requests.some(r => JSON.stringify(r.messages).includes("Host recovery")));
    if (mode === "limit" || mode === "disabled") assert.equal(outcome.report?.handoff?.recovery, mode);
    if (mode === "budget") assert.equal(outcome.report?.handoff?.recovery, "limit");
  }
  const { run } = await fixture([batch(task), done], {
    PreToolUse: [{ matcher: "^Agent$", handler: () => ({ updatedInput: { recover: true } }) }],
  });
  assert.deepEqual((await run()).starts, []);
});

test("handoff: a second failed attempt cannot rewrite completed work, leak sibling data or launch downstream", async () => {
  for (const bad of [write("out/a"), write("out/unrelated"), page(0, "sibling")]) {
    const { run, root } = await fixture([batch(task), a, done, { toolCalls: [bad] }, done, done]);
    const { starts, report, results } = await run();
    assert.deepEqual(starts, ["api", "api (2/2)"]);
    assert.equal(report.handoff?.recovery, "exhausted");
    assert.equal(report.handoff?.failures.length, 2);
    assert.equal(results[1].metadata?.dependencyBlocked, true);
    assert.equal(readFileSync(join(root, "out/a"), "utf8"), "private-first-attempt");
    assert.ok(!existsSync(join(root, "out/unrelated")));
  }
});

test("handoff: input, output or missing target changed while handing over stops all further writes", async () => {
  for (const file of ["out/source", "out/a", "out/b"]) {
    const { run, root, provider } = await fixture([batch(task), { toolCalls: [read("out/source")] }, a, done, done]);
    mkdirSync(join(root, "out"));
    writeFileSync(join(root, "out/source"), "source");
    const { starts, results } = await run(label => {
      if (label.endsWith("(2/2)")) writeFileSync(join(root, file), "external update");
    });
    assert.deepEqual(starts, ["api", "api (2/2)"]);
    assert.equal(results[0].metadata?.reason, "stale_dependency");
    assert.equal(provider.requests.length, 5, "stale handoff must stop before the next child model call");
    assert.equal(readFileSync(join(root, file), "utf8"), "external update");
    if (file !== "out/b") assert.ok(!existsSync(join(root, "out/b")));
  }
});

test("handoff: 20 files can be paged without bodies, protected paths or cross-turn access", async () => {
  const files = Array.from({ length: 20 }, (_, i) => write("out/f" + i, "private-body"));
  const { run, root } = await fixture([{ toolCalls: [agent({ ...task, recover: false })] },
    { toolCalls: files }, { toolCalls: [read("out/.env")] }, done,
    { toolCalls: [page(), page(8), page(16)] }, done, { toolCalls: [page()] }, done]);
  mkdirSync(join(root, "out"));
  writeFileSync(join(root, "out/.env"), "PRIVATE=private-body");
  const { results, report } = await run();
  assert.equal(report.modified_files.length, 12);
  assert.equal(report.handoff?.files, 20);
  const pages = results.slice(1).map(r => JSON.parse(r.content));
  assert.deepEqual(pages.map(p => p.next), [8, 16, null]);
  assert.equal(new Set(pages.flatMap(p => p.items.map((item: { path: string }) => item.path))).size, 20);
  assert.doesNotMatch(JSON.stringify(pages), /private-body|\.env/);
  assert.equal((await run()).results[0].isError, true);
});

test("handoff: failed real Node test needs an actual new repair and a fresh passing run", async () => {
  const { run, root } = await fixture([batch(contract), red, done, inspect, green, done, done, done]);
  const { starts, report, results } = await run();
  assert.deepEqual(report.commands, [1, 0], results[0].content);
  assert.equal(report.acceptance, "verified");
  assert.deepEqual(starts, ["api", "api (2/2)", "web"]);
  assert.equal(report.handoff?.failures[0].test?.failed, 1);
  assert.equal(report.progress?.last_test?.passed, 1);
  assert.equal(JSON.parse(readFileSync(join(root, "login.json"), "utf8")).timeoutMs, 60000);
});

test("handoff: a parallel sibling finishes once, a turn-limited worker resumes and re-reads watch", async () => {
  const watched = { ...shipping, scope: ["out", "contract.json"], watch: ["contract.json"] };
  const { root, provider, run } = await fixture([
    { toolCalls: [...batch(watched).toolCalls, agent({ task_id: "free", scope: ["free"] })] }, done,
  ], undefined, 3);
  writeFileSync(join(root, "contract.json"), "{}");
  const check = { toolCalls: [read("contract.json")] };
  const worker = new MockProvider([check, config("api", 100), check, check, config("client", 100), done]);
  const sibling = new MockProvider([{ ...done, delayMs: 20 }]);
  const web = new MockProvider([done]);
  const original = provider.stream.bind(provider);
  provider.stream = req => {
    if (!req.system.includes("<subagent_brief>")) return original(req);
    const text = JSON.stringify(req.messages[0]);
    return (text.includes("written:out/a") ? worker : text.includes("free") ? sibling : web).stream(req);
  };
  const { starts, results } = await run();
  assert.equal(sibling.requests.length, 1);
  assert.equal(web.requests.length, 1);
  assert.equal(starts.at(-1), "web");
  const report = results.map(r => r.metadata?.report as DelegationReport).find(r => r?.task_id === "api");
  assert.equal(report?.handoff?.failures[0].reason, "blocking_limit");
  assert.equal(report?.handoff?.recovery, "recovered");
  assert.equal(report?.acceptance, "verified");
});

test("handoff: if a hook changes a previously accepted file while approving recovery, the write is stopped", async () => {
  const { run, root } = await fixture([batch(task), a, done, b, done, done], {
    PreToolUse: [{ matcher: "^Write$", handler: ({ toolInput, cwd }) => {
      if (toolInput?.file_path === "out/b") writeFileSync(join(cwd, "out/a"), "changed in hook");
      return {};
    } }],
  });
  const { results } = await run();
  assert.equal(results[0].metadata?.reason, "stale_dependency");
  assert.ok(!existsSync(join(root, "out/b")));
});

test("handoff: stale test, same JSON, different shell, skipped rerun or smaller suite cannot pass", async () => {
  for (const mode of ["stale", "repeat", "shell", "skip", "shrink", "no-change"]) {
    const repair = mode === "repeat" ? write("login.json", '{ "timeoutMs": 60 }') : green.toolCalls[0];
    const check = mode === "shell" ? { name: "Bash", input: { command: "node --version" } } : bash;
    const { run, root } = await fixture([batch(contract), red, done, inspect,
      { toolCalls: [...(mode === "no-change" ? [] : [repair]), ...(mode === "skip" ? [] : [check])] }, done, done]);
    if (mode === "shrink") writeFileSync(join(root, "login.test.cjs"),
      'const t=require("node:test"),x=require("./login.json").timeoutMs;t("stable",()=>{});t("needed",{skip:x===60000},()=>require("node:assert").fail());');
    const { starts, report, results } = await run(label => {
      if (mode === "stale" && label.endsWith("(2/2)")) writeFileSync(join(root, "login.test.cjs"), "/* external */");
    });
    assert.deepEqual(starts, ["api", "api (2/2)"], mode);
    assert.equal(report.acceptance, "failed", mode);
    assert.equal(results[1].metadata?.dependencyBlocked, true);
    if (mode === "repeat") assert.equal(JSON.parse(readFileSync(join(root, "login.json"), "utf8")).timeoutMs, 60);
    if (mode !== "shrink") assert.ok(!report.commands.includes(0));
  }
});
