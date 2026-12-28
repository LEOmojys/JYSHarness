/** Opt-in live check. Only the generated JSON file is writable. No model code is run. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../src/core/config.ts";
import { Session } from "../src/core/session.ts";
import { createProvider } from "../src/providers/index.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import { testWorkspace } from "./testWorkspace.ts";

const command = "node --test --test-isolation=none shipping.test.cjs";
const target = "shipping.json";

// Deliberately allow a request as large as the entire budget. While the first
// reservation is live the second reader must still be able to start.
async function parallel() {
  const root = testWorkspace("agent-progress");
  const { provider, model } = createProvider({ settings: loadSettings(root).settings });
  assert.notEqual(provider.id, "mock");
  const tasks = ["north", "south"].map((id, i) => {
    const file = id + ".json";
    writeFileSync(join(root, file), JSON.stringify({ fee: i ? 123 : 456 }));
    return { task_id: id, type: "explore", scope: [file], prompt: "Use Read once on " + file + " and report only the fee." };
  });
  const caps: number[] = [];
  const start = performance.now();
  let active = 0, peak = 0, ok = 0, terminal = "";
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    caps.push(req.maxTokens);
    peak = Math.max(peak, ++active);
    try { yield* stream(req); } finally { active--; }
  };
  const session = new Session({
    workspaceRoot: root, provider, model, logger: new Logger("error"), rules: emptyRuleSet(),
    settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTokens: 40000, taskTokenBudget: 40000,
      subagentMaxTurns: 4, maxDelegations: 2, maxTurns: 3 },
    approve: async req => ["Read", "Agent"].includes(req.toolName) ? "allow" : "deny",
    hooks: { PreToolUse: [{ handler: ({ sessionId, toolName, toolInput }) => {
      const parent = sessionId === session.sessionId;
      if (parent && toolName === "Agent" && toolInput?.type === "explore" &&
          tasks.some(t => t.task_id === toolInput.task_id && JSON.stringify(t.scope) === JSON.stringify(toolInput.scope))) return {};
      if (!parent && toolName === "Read" && tasks.some(t => t.scope.includes(String(toolInput?.file_path)))) return {};
      return { decision: "deny", reason: "Outside the read-only scenario." };
    } }] },
  });
  await session.init();
  const prompt = "Call Agent twice in ONE response using these two exact objects. Then briefly report both fees. " + JSON.stringify(tasks);
  for await (const ev of session.send(prompt, AbortSignal.timeout(90000))) {
    if (ev.type === "done") terminal = ev.reason;
    if (ev.type === "tool_end" && ev.name === "Agent" && !ev.result.isError) {
      const report = ev.result.metadata?.report as { task_id: string; tool_requests: number };
      assert.ok(report.tool_requests && ev.result.content.includes(report.task_id === "north" ? "456" : "123"));
      ok++;
    }
  }
  console.log({ scenario: "parallel", model, caps, peak, ok, terminal, ms: Math.round(performance.now() - start) });
  assert.equal(peak, 2);
  assert.equal(ok, 2);
  assert.equal(terminal, "completed");
}

for (const scenario of process.argv.length > 2 ? process.argv.slice(2) : ["cycle", "progress", "recover", "parallel"]) {
  if (scenario === "parallel") { await parallel(); continue; }
  assert.ok(["cycle", "progress", "recover"].includes(scenario));
  const root = testWorkspace("agent-progress");
  const { provider, model } = createProvider({ settings: loadSettings(root).settings });
  assert.notEqual(provider.id, "mock");
  const correct = [8, 12, 5, 3, 15, 10];
  const candidates = scenario === "progress" ? correct.map((_, i) => correct.map((n, j) => j <= i ? n : 0)) :
    Array.from({ length: scenario === "cycle" ? 8 : 4 }, (_, i) => [i % 2 ? 12 : 6, ...correct.slice(1)]);
  if (scenario === "recover") candidates.push(correct);
  const suite = `const rates = require("./shipping.json");
    const expected = ${JSON.stringify(correct)};
    expected.forEach((fee,i) => require("node:test")("zone " + i, () => require("node:assert/strict").equal(rates[i],fee)));`;
  writeFileSync(join(root, "shipping.test.cjs"), suite);
  let requests = 0, writes = 0, scheduled = false, warnedAt = 0;
  const results: number[] = [];
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    requests++;
    if (!warnedAt && req.messages.some(m => m.role === "user" && m.isMeta && m.content.some(b =>
      b.type === "text" && b.text.includes("文件状态和失败诊断正在重复")))) warnedAt = results.length;
    yield* stream(req);
  };
  const session = new Session({
    workspaceRoot: root, model, provider, logger: new Logger("error"), rules: emptyRuleSet(),
    settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTokens: 1200,
      subagentMaxTurns: 19, taskTokenBudget: 135000, subagentTimeoutMs: 150000 },
    approve: async req => ["Read", "Write"].includes(req.toolName) ||
      (req.toolName === "Bash" && req.input.command === command) ? "allow" : "deny",
    hooks: {
      PreToolUse: [{ handler: ({ toolName, toolInput }) => {
        if (toolName === "Read" && toolInput?.file_path === target) return {};
        if (toolName === "Write" && toolInput?.file_path === target && writes === results.length &&
            !scheduled && writes < candidates.length && String(toolInput.content).replace(/\s/g, "") === JSON.stringify(candidates[writes])) {
          scheduled = true;
          return {};
        }
        if (toolName === "Bash" && toolInput?.command === command && !toolInput.run_in_background &&
            (scheduled || writes === results.length + 1)) return {};
        return { decision: "deny", reason: "This step was not executed. Completed checks: " + results.length +
          ". Use relative paths. Next action: " + (writes > results.length || scheduled ? command :
          writes < candidates.length ? "Write shipping.json with " + JSON.stringify(candidates[writes]) : "finish") };
      } }],
      PostToolUse: [{ handler: ({ toolName, toolResult }) => {
        if (toolName === "Write") {
          scheduled = false;
          if (toolResult?.startsWith("Wrote ")) writes++;
        }
        if (toolName === "Bash") {
          const failures = /^(?:ℹ|#) fail (\d+)/m.exec(toolResult ?? "");
          results.push(failures ? Number(failures[1]) : -1);
        }
        return {};
      } }],
    },
  });
  await session.init();
  const start = performance.now();
  const outcome = await session.runSubagent(
    "Reproduce the shipping rate update worker on a disposable checkout. Process this ordered queue exactly, including duplicate deliveries. " +
    "For each item issue Write to shipping.json with just that JSON array then Bash with exactly " + command +
    ". Use relative paths. Process ONE item per response, both tools in order. Do not skip items or edit tests. " +
    "After a failure process the next item. Stop at first green test or end of queue and briefly report. Queue " + JSON.stringify(candidates),
    1, { acceptance_criteria: ["command:" + command] }, AbortSignal.timeout(150000));
  const stats = session.stats;
  const tokens = stats.inputTokens + stats.outputTokens + (stats.cacheReadTokens ?? 0) + (stats.cacheCreationTokens ?? 0);
  console.log({ scenario, model, requests, tokens, ms: Math.round(performance.now() - start), writes, results,
    ok: outcome.ok, reason: outcome.reason, warnedAt, report: outcome.report, last: outcome.report?.progress?.last_test });
  assert.equal(readFileSync(join(root, "shipping.test.cjs"), "utf8"), suite);
  assert.equal(writes, results.length);
  if (scenario === "cycle") {
    assert.ok(!outcome.ok && results.length >= 4 && results.every(n => n === 1));
    // A cooperative live model can stop on the warning before the hard stop.
    // Keep the two outcomes distinct. The forced loop is covered by the session test.
    assert.equal(warnedAt, 4, "the model must receive the repeated failure diagnostic after ABAB");
    if (outcome.reason === "stalled") {
      assert.equal(writes, 6);
      assert.equal(outcome.report?.progress?.replans, 1);
    } else {
      assert.equal(outcome.reason, "acceptance_failed");
      assert.ok(writes === 4 || writes === 5);
      console.log("Child ended before the hard stop. This run verifies warning delivery and failed acceptance only.");
    }
    assert.equal(outcome.report?.acceptance, "failed");
    assert.ok(outcome.report?.pending.includes("command:" + command));
    assert.ok(writes < candidates.length);
  } else {
    assert.equal(outcome.ok, true);
    assert.deepEqual(results, scenario === "progress" ? [5,4,3,2,1,0] : [1,1,1,1,0]);
    assert.deepEqual(JSON.parse(readFileSync(join(root, target), "utf8")), correct);
  }
}
