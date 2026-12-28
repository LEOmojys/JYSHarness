/** Live opt-in completion checks. Use only generated files and bounded model calls. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../src/core/config.ts";
import { Session } from "../src/core/session.ts";
import { createProvider } from "../src/providers/index.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import { testWorkspace } from "./testWorkspace.ts";

const cases = ["blocked", "repair", "format", "docs", "stable", "import"];
const selected = process.argv.slice(2);
for (const scenario of selected.length ? selected : cases) {
  assert.ok(cases.includes(scenario));
  const root = testWorkspace("input-review");
  const { provider, model } = createProvider({ settings: loadSettings(root).settings });
  assert.notEqual(provider.id, "mock");
  const code = scenario === "import";
  const input = code ? "shipping.cjs" : scenario === "docs" ? "notes.md" : "shipping.json";
  const output = code ? "checkout.cjs" : "checkout.json";
  const oldSource = 'module.exports = () => require("./shipping.cjs").price;';
  const newSource = oldSource.replace(".price", ".fee");
  const testFile = "checkout.test.cjs";
  const verify = "node --test --test-isolation=none " + testFile;
  let verified = false;
  const initial = { freeAbove: 100, fee: 8 };
  const latest = ["blocked", "repair"].includes(scenario) ? { freeAbove: 129, fee: 12 } : initial;
  writeFileSync(join(root, input), code ? "exports.price = 8;" : input === "notes.md" ? "Storefront notes" : JSON.stringify(initial));
  if (code) writeFileSync(join(root, testFile),
    'const checkout = require("./checkout.cjs"); require("node:test")("shipping", () => require("node:assert/strict").equal(checkout(), 12));');
  const task = { task_id: "client", scope: [input, output], acceptance_criteria: ["written:" + output],
    prompt: code ? "Read shipping.cjs then Write checkout.cjs with exactly this source: " + oldSource : input === "notes.md"
      ? 'Read notes.md for background. Then Write checkout.json with exactly {"freeAbove":100,"fee":8}.'
      : "Read shipping.json then Write checkout.json. Copy both freeAbove and fee exactly. Use relative paths." };
  let terminal = "", changed = false, requests = 0, parentWrites = 0;
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) { requests++; yield* stream(req); };
  const session = new Session({
    workspaceRoot: root, provider, model, logger: new Logger("error"), rules: emptyRuleSet(),
    settings: { permissionMode: "default", sandboxMode: "workspace-write", maxDelegations: 1,
      maxTurns: 8, subagentMaxTurns: 6, maxTokens: 2200, taskTokenBudget: 90000 },
    approve: async req => ["Agent", "Read", "Write"].includes(req.toolName) ||
      (code && req.toolName === "Bash" && req.input.command === verify) ? "allow" : "deny",
    hooks: { PreToolUse: [{ handler: ({ sessionId, toolName, toolInput }) => {
      const parent = sessionId === session.sessionId;
      if (parent && !changed && toolName === "Agent" && !toolInput?.watch && !toolInput?.after &&
          JSON.stringify(toolInput?.scope) === JSON.stringify(task.scope)) return {};
      if (toolName === "Read" && task.scope.includes(String(toolInput?.file_path))) return {};
      if (code && parent && toolName === "Read" && toolInput?.file_path === testFile) return {};
      if (code && parent && changed && toolName === "Bash" && toolInput?.command === verify &&
          !toolInput?.run_in_background && readFileSync(join(root, output), "utf8").trim() === newSource) return {};
      // Only these two known fixture implementations may be executed.
      if (toolName === "Write" && toolInput?.file_path === output &&
          (code ? String(toolInput.content).trim() === (parent ? newSource : oldSource) : !parent || scenario === "repair")) {
        if (parent) parentWrites++;
        return {};
      }
      return { decision: "deny", reason: "Outside the fixture permissions. Stop and report unfinished work." };
    } }] },
  });
  await session.init();
  const prompt = "Call Agent once with this exact object. Then briefly report the result. " +
    (code ? "Use relative paths. For required review Read the current files, use Write to update only the property name in the exact source if needed. Read checkout.test.cjs and run " + verify + " via Bash. " :
      "Use relative paths and only Read and Write for any required review. ") +
    (scenario === "blocked" ? "Parent writes are unavailable. Do not retry or delegate again. " : "") +
    JSON.stringify(task);
  const start = performance.now();
  for await (const ev of session.send(prompt, AbortSignal.timeout(120000), undefined, live => {
    if (live.type !== "subagent_end" || !live.ok || changed) return;
    changed = true;
    if (code) writeFileSync(join(root, input), "exports.fee = 12;");
    else if (scenario !== "stable") writeFileSync(join(root, input), scenario === "docs" ? "Updated notes only" :
      JSON.stringify(latest, null, scenario === "format" ? 2 : undefined));
  })) {
    if (ev.type === "tool_end" && ev.name === "Bash" && ev.result.metadata?.exitCode === 0) verified = true;
    if (ev.type === "done") terminal = ev.reason;
  }
  const stats = session.stats;
  const tokens = stats.inputTokens + stats.outputTokens + (stats.cacheReadTokens ?? 0) + (stats.cacheCreationTokens ?? 0);
  const metrics = { model, scenario, terminal, requests, tokens, ms: Math.round(performance.now() - start), parentWrites };
  if (code) {
    console.log({ ...metrics, verified });
    assert.ok(verified && changed && parentWrites === 1);
    assert.equal(terminal, "completed");
    assert.equal(readFileSync(join(root, output), "utf8").trim(), newSource);
    continue;
  }
  const config = JSON.parse(readFileSync(join(root, output), "utf8"));
  const fee = (amount: number) => amount >= config.freeAbove ? 0 : config.fee;
  const passes = [99, 100, 128, 129, 200].every(n => fee(n) === (n >= latest.freeAbove ? 0 : latest.fee));
  console.log({ ...metrics, legacyTest: fee(200) === 0, boundaryTests: passes });
  assert.ok(changed && fee(200) === 0);
  assert.equal(terminal, scenario === "blocked" ? "review_required" : "completed");
  assert.equal(passes, scenario !== "blocked");
  if (scenario !== "repair") assert.equal(parentWrites, 0);
}
