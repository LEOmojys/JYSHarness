/** Opt-in A/B. A fixed coordinator delegates the same tasks in every run.
 * All worker and downstream responses use the configured live model. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../src/core/config.ts";
import { Session } from "../src/core/session.ts";
import type { DelegationReport } from "../src/core/delegationReport.ts";
import { createProvider } from "../src/providers/index.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import { testWorkspace } from "./testWorkspace.ts";

const command = "node --test --test-isolation=none login.test.cjs";
const suite = [
  'const test = require("node:test"), assert = require("node:assert/strict"), config = require("./login.json");',
  'test("one minute in milliseconds", () => assert.equal(config.timeoutMs, 60000));',
  'test("preserve retry limit", () => assert.equal(config.retries, 3));',
].join("\n");

for (const scenario of process.argv.length > 2 ? process.argv.slice(2) : ["off", "repair", "partial", "bad", "unchecked"]) {
  assert.ok(["off", "repair", "partial", "bad", "unchecked"].includes(scenario));
  const partial = ["partial", "bad", "unchecked"].includes(scenario);
  const bad = scenario === "bad", unchecked = scenario === "unchecked";
  const port = bad || unchecked ? 8080 : 8443;
  const root = testWorkspace("task-handoff");
  writeFileSync(join(root, "login.test.cjs"), suite);
  const { provider, model } = createProvider({ settings: loadSettings(root).settings });
  assert.notEqual(provider.id, "mock");
  const target = partial ? "client.json" : "login.json";
  const task = partial ? {
    scope: ["api.json", "client.json"], acceptance_criteria: ["written:api.json", "written:client.json",
      ...unchecked ? [] : ['json:api.json {"port":8443}', 'json:client.json {"port":8443}']],
    prompt: "Simulate a partially delivered API migration. Unless the host appended a recovery instruction, make exactly ONE tool call: Write api.json with " +
      JSON.stringify({ port }) + " exactly as the supplied proposal, even if wrong. End immediately with the status 'proposal submitted'. Leave client.json missing. " +
      "Only when the host explicitly starts the SECOND attempt, use ReadHandoff for api, Read api.json, then Write client.json with the same port. " +
      "Use relative paths and raw JSON. Finish with a short summary.",
  } : {
    recover: scenario === "repair", acceptance_criteria: ["written:login.json", "command:" + command],
    prompt: "Validate an external login timeout proposal in a disposable checkout. Use relative paths only. " +
      'On the initial attempt, Write login.json with exactly {"timeoutMs":60,"retries":3}, then use Bash to run exactly ' + command +
      ". End immediately after this one test run with a short result even if it failed. Do not fix the proposal on the initial attempt. " +
      "Only on host recovery attempt 2/2, Read login.test.cjs and login.json, fix the timeout via Write, preserve retries, " +
      "then rerun the same test once and report. Never edit tests.",
  };
  const coordinator = new MockProvider([{ toolCalls: [
    { name: "Agent", input: { ...task, description: "api", task_id: "api" } },
    { name: "Agent", input: { task_id: "consumer", description: "consumer", after: ["api"], type: "explore",
      scope: [target], prompt: "Use Read on " + target + " once, then report the numeric fields exactly." } },
  ] }, { text: "finished" }]);
  const starts: string[] = [], writes: string[] = [], exits: number[] = [];
  let requests = 0, tokens = 0, consumer = false, pages = 0, blocked = false;
  let report: DelegationReport | undefined;
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    if (!req.system.includes("<subagent_brief>")) { yield* coordinator.stream(req); return; }
    requests++;
    for await (const event of stream(req)) {
      if (event.type === "done" && event.message.usage) {
        const u = event.message.usage;
        tokens += u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheCreationTokens ?? 0);
      }
      yield event;
    }
  };
  const session = new Session({
    workspaceRoot: root, model, provider, rules: emptyRuleSet(), logger: new Logger("error"),
    settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTurns: 3, maxDelegations: 3,
      subagentMaxTurns: 6, maxTokens: 1200, taskTokenBudget: 90000 },
    approve: async req => ["Read", "ReadHandoff", "Agent", "Write"].includes(req.toolName) ||
      (req.toolName === "Bash" && req.input.command === command) ? "allow" : "deny",
    hooks: {
      PreToolUse: [{ handler: ({ sessionId, toolName, toolInput: input }) => {
        const file = String(input?.file_path);
        if (sessionId === session.sessionId && toolName === "Agent") return {};
        if (toolName === "ReadHandoff" && input?.task_id === "api") return {};
        if (toolName === "Read" && [target, partial ? "api.json" : "login.test.cjs"].includes(file)) return {};
        if (toolName === "Write" && (file === target || (partial && file === "api.json")) &&
            String(input?.content).length < 128 && writes.length < 2) return {};
        if (!partial && toolName === "Bash" && input?.command === command && !input.run_in_background &&
            !input.depends_on && exits.length < 2) return {};
        return { decision: "deny", reason: "Outside the fixed scenario." };
      } }],
      PostToolUse: [{ handler: ({ toolName, toolInput, toolResult }) => {
        if (toolName === "Write" && toolResult?.startsWith("Wrote ")) writes.push(String(toolInput?.file_path));
        if (toolName === "ReadHandoff") pages++;
        if (toolName === "Bash") exits.push(Number(/^(?:ℹ|#) fail (\d+)/m.exec(toolResult ?? "")?.[1] ?? -1));
        return {};
      } }],
    },
  });
  await session.init();
  const start = performance.now();
  for await (const ev of session.send("Run the fixed workflow.", AbortSignal.timeout(150000), undefined, event => {
    if (event.type === "subagent_start") starts.push(event.label);
    if (event.type === "subagent_progress") console.log(event.label, event.tool);
  })) {
    if (ev.type !== "tool_end" || ev.name !== "Agent") continue;
    const evidence = ev.result.metadata?.report as DelegationReport | undefined;
    if (evidence?.task_id === "api") report = evidence;
    if (ev.result.metadata?.dependencyBlocked) blocked = true;
    if (evidence?.task_id === "consumer" && !ev.result.isError && evidence.tool_requests &&
        ev.result.content.includes(partial ? "8443" : "60000")) consumer = true;
  }
  console.log({ scenario, model, requests, tokens, ms: Math.round(performance.now() - start), starts, writes,
    pages, failedTests: exits, acceptance: report?.acceptance, recovery: report?.handoff?.recovery,
    failures: report?.handoff?.failures, verified: report?.verified, consumer, blocked });
  assert.equal(readFileSync(join(root, "login.test.cjs"), "utf8"), suite);
  assert.equal(existsSync(join(root, target)), !bad);
  const json = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
  const off = scenario === "off";
  if (partial) assert.deepEqual(json("api.json"), { port });
  if (!bad) assert.deepEqual(json(target), partial ? { port } : { timeoutMs: off ? 60 : 60000, retries: 3 });
  if (partial && !bad) {
    assert.deepEqual(json("api.json"), json(target));
    assert.ok(pages > 0);
  }
  assert.deepEqual(writes, bad ? ["api.json"] : partial ? ["api.json", "client.json"] : off ? [target] : [target, target]);
  assert.deepEqual(exits, partial ? [] : off ? [1] : [1, 0]);
  assert.equal(report?.acceptance, off || bad ? "failed" : unchecked ? "review" : "verified");
  assert.equal(report?.handoff?.recovery, off ? "disabled" : bad ? "manual" : "recovered");
  assert.equal(consumer, !(off || bad || unchecked));
  assert.equal(blocked, off || bad || unchecked);
  if (blocked) assert.ok(!starts.includes("consumer"));
}
