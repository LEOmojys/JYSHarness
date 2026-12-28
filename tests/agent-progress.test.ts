import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentProgress } from "../src/core/agentProgress.ts";
import { TaskBudget, TaskBudgetExceeded } from "../src/core/taskBudget.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { Session } from "../src/core/session.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import type { DelegationReport } from "../src/core/delegationReport.ts";

const cmd = "node --test --test-isolation=none rates.test.cjs";
const criterion = "command:" + cmd;
const bash = { name: "Bash", input: { command: cmd } };
const done = { text: "done" };
function result(failed: number, passed: number, label = "test", elapsed = 1, skipped = 0) {
  return { content: [label + " (" + elapsed + "ms)", "# tests " + (passed + failed + skipped), "# pass " + passed,
    "# fail " + failed, "# skipped " + skipped, "# todo 0", "# cancelled 0", "# duration_ms " + elapsed].join("\n"),
    metadata: { exitCode: failed ? 1 : 0 } };
}

async function fixture(turns: MockTurn[]) {
  const root = testWorkspace("progress");
  const provider = new MockProvider(turns);
  const session = new Session({ workspaceRoot: root, provider, model: provider.model, logger: new Logger("error"),
    rules: emptyRuleSet(), approve: async () => "allow", settings: { sandboxMode: "workspace-write",
      permissionMode: "bypassPermissions", subagentTimeoutMs: 60000 } });
  await session.init();
  return { session, provider, root };
}

test("progress: repeated states must also reproduce failed diagnostics in separate rounds", () => {
  for (const period of [1, 2, 3]) {
    const guard = new AgentProgress();
    const start = Math.max(3, period * 2);
    for (let i = 1; i <= start + 2; i++) {
      guard.commit("a", String(i % period));
      guard.command(cmd, result(1, 1, "error " + (i % period), i));
      const action = guard.finishRound(true);
      if (i < start) assert.equal(action, undefined);
      if (i === start) assert.match(action!.note, /诊断/);
      if (i === start + 1) assert.match(action!.note, /根因/);
      assert.equal(!!action?.stop, i === start + 2);
    }
  }
  for (const kind of ["changed-file", "changed-error", "writes-only", "grouped", "parent", "background", "unknown"]) {
    const guard = new AgentProgress();
    for (let i = 0; i < 12; i++) {
      guard.commit("same", kind === "changed-file" ? String(i) : "unchanged");
      const output = result(1, 1, kind === "changed-error" ? String(i) : "failure");
      if (kind === "grouped") guard.command(cmd, output);
      if (kind !== "writes-only") guard.command(cmd, { ...output, metadata: { ...output.metadata,
        ...(kind === "background" ? { jobId: "job_1" } : {}), outcomeUnknown: kind === "unknown" } });
      assert.ok(!guard.finishRound(kind !== "parent")?.stop, kind);
    }
  }
});

test("progress: passing, new diagnostics and meaningful improvements clear the stop sequence", () => {
  const guard = new AgentProgress();
  for (let i = 0; i < 20; i++) {
    const n = i % 5 === 4 ? 0 : 1;
    guard.command(cmd, result(n, 4 - n));
    assert.ok(!guard.finishRound(true)?.stop);
  }
  for (let i = 10; i >= 0; i--) {
    guard.command(cmd, result(i, 10 - i));
    assert.equal(guard.finishRound(true), undefined);
  }
});

test("progress: fewer executed tests cannot satisfy a previously larger command until restored", () => {
  for (const pytest of [false, true]) {
    const guard = new AgentProgress();
    const command = pytest ? "python -m pytest -q" : cmd;
    const promise = "command:" + command;
    const check = (passed: number, failed: number, skipped: number) => {
      const output = result(failed, passed, "secret-body", 1, skipped);
      if (pytest) output.content = failed + " failed, " + passed + " passed, " + skipped + " skipped in 0.42s";
      guard.command(command, output);
      guard.finishRound(true);
      const report: DelegationReport = { tool_requests: 1, tool_errors: 0, modified_files: [], commands: [0],
        acceptance: "verified", pending: [], verified: [promise] };
      guard.report(report, [promise]);
      assert.doesNotMatch(JSON.stringify(report), /secret-body/);
      return report;
    };
    check(2, 1, 0);
    assert.equal(check(2, 0, 0).acceptance, "failed");
    assert.deepEqual(check(2, 0, 1).pending, [promise]);
    assert.equal(check(3, 0, 0).acceptance, "verified");
  }
});

test("progress: a broken child tool does not consume the sibling or parent breaker", async () => {
  const broken = { toolCalls: [{ name: "Probe", input: {} }] };
  const { session, provider } = await fixture([broken, broken, broken, broken, done, broken, done]);
  let calls = 0;
  session.setExtensionTools([{ name: "Probe", isReadOnly: true, description: "fixture", isConcurrencySafe: () => true,
    inputSchema: { type: "object" }, async call() { return ++calls <= 3 ? { content: "broken", isError: true } : { content: "ok" }; } }]);
  assert.ok(!(await session.runSubagent("probe", 1)).ok);
  assert.equal(calls, 3);
  assert.match(JSON.stringify(provider.requests[4].messages), /paused for/);
  assert.equal(session.toolHealth.check("Probe"), null);
  assert.ok((await session.runSubagent("probe again", 1)).ok);
  assert.equal(calls, 4);
});

test("progress: missing paths do not disable an unrelated valid read", async () => {
  const read = (file_path: string) => ({ toolCalls: [{ name: "Read", input: { file_path } }] });
  const { root, session, provider } = await fixture([read("absent"), read("absent"), read("absent"), read("absent"), read("present"), done]);
  writeFileSync(join(root, "present"), "read succeeded");
  const outcome = await session.runSubagent("check", 1);
  assert.match(JSON.stringify(provider.requests.at(-1)?.messages), /paused for.*read succeeded/);
  assert.equal(outcome.report?.tool_errors, 4);
  assert.ok(outcome.ok);
});

test("progress: real skipped test cannot verify a promised command", async () => {
  const { root, session } = await fixture([{ toolCalls: [bash] }, { toolCalls: [
    { name: "Write", input: { file_path: "skip.json", content: "true" } }, bash] }, done]);
  writeFileSync(join(root, "rates.test.cjs"), `
    const test = require("node:test");
    test("retained", () => {});
    test("removed", { skip: require("node:fs").existsSync("skip.json") }, () => require("node:assert").fail());
  `);
  const out = await session.runSubagent("verify", 1, { acceptance_criteria: [criterion] });
  assert.deepEqual(out.report?.commands, [1, 0]);
  assert.equal(out.reason, "acceptance_failed");
  assert.equal(out.report?.progress?.reduced_tests, 1);
  assert.deepEqual(out.report?.pending, [criterion]);
});

test("progress: real shell and atomic writes stop an alternating child, preserve evidence and skip its downstream", async () => {
  const turns = Array.from({ length: 6 }, (_, i) => ({ toolCalls: [
    { name: "Write", input: { file_path: "rates.json", content: String(i % 2) } }, bash] }));
  const { root, session, provider } = await fixture([{ toolCalls: [
    { name: "Agent", input: { task_id: "rates", prompt: "fix", acceptance_criteria: [criterion] } },
    { name: "Agent", input: { task_id: "release", prompt: "release", after: ["rates"] } }] }, ...turns, done]);
  writeFileSync(join(root, "rates.test.cjs"),
    'require("node:test")("fees",()=>require("node:assert/strict").equal(require("./rates.json"),12));');
  const outcomes = [];
  for await (const ev of session.send("go", AbortSignal.timeout(60000))) {
    if (ev.type === "tool_end") outcomes.push(ev.result);
  }
  assert.equal(outcomes[0].metadata?.reason, "stalled", outcomes[0].content);
  assert.equal(outcomes[1].metadata?.dependencyBlocked, true);
  const report = outcomes[0].metadata!.report as DelegationReport;
  assert.equal(report.acceptance, "failed");
  assert.equal(report.progress?.warnings, 1);
  assert.equal(report.progress?.replans, 1);
  assert.equal(report.progress?.last_test?.failed, 1);
  assert.equal(provider.requests.length, 8);
  assert.ok(existsSync(join(root, "rates.json")));
});

test("budget: competing requests cannot spend a queued sibling's base and return unused capacity", async () => {
  const budget = new TaskBudget(100000);
  const provider = new MockProvider([{ text: "a" }, { text: "b" }]);
  const req = { messages: [], system: "", model: provider.model, tools: [], maxTokens: 80000 };
  budget.protect(["a", "b", "c"]);
  assert.equal(budget.available("a"), 54000);
  const first = budget.stream(provider, req, 4000, "a");
  await first.next();
  assert.equal(provider.requests[0].maxTokens, 50000);
  assert.equal(budget.available("b"), 18000);
  await assert.rejects(budget.stream(provider, req, 19000, "b").next(), TaskBudgetExceeded);
  for await (const _ of budget.stream(provider, req, 4000, "b")) { /* drain */ }
  assert.equal(provider.requests[1].maxTokens, 14000);
  assert.equal(budget.available("c"), 18000);
  for await (const _ of first) { /* drain */ }
  assert.equal(budget.available("a"), 54000 - 1290);
  budget.release("b");
  budget.release("c");
  assert.equal(budget.available("a"), 90000 - 2580);
  assert.equal(budget.available(false), 100000 - 2580);
});

test("budget: a real parallel batch preserves room for its sibling and parent when the first child reserves its maximum", async () => {
  const agents = ["a", "b"].map(prompt => ({ name: "Agent", input: { prompt, type: "explore", scope: [prompt] } }));
  const { session, provider } = await fixture([{ toolCalls: agents }, { ...done, delayMs: 80 }, done, done]);
  session.applyBehavior({ taskTokenBudget: 40000, maxTokens: 40000 });
  let ok = 0;
  for await (const ev of session.send("go", AbortSignal.timeout(10000))) {
    if (ev.type === "tool_end" && !ev.result.isError) ok++;
    if (ev.type === "done") assert.equal(ev.reason, "completed");
  }
  assert.equal(ok, 2);
  assert.equal(provider.requests.length, 4);
  assert.ok(provider.requests[1].maxTokens < 24000);
  assert.ok(provider.requests[2].maxTokens > 0);
  assert.ok(provider.requests[3].maxTokens > 24000);
});
