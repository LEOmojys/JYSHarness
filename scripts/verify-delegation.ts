/** Opt-in live API check. Only disposable JSON fixtures are exposed to the model. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testWorkspace } from "./testWorkspace.ts";
import { loadSettings } from "../src/core/config.ts";
import { Session } from "../src/core/session.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { createProvider } from "../src/providers/index.ts";
import { Logger } from "../src/util/log.ts";
import type { DelegationReport } from "../src/core/delegationReport.ts";

const root = testWorkspace("live-delegation");
const { settings } = await loadSettings(root);
const { provider, model } = createProvider({ settings });
assert.notEqual(provider.id, "mock", "A live model provider is required.");
console.log(provider.id, model);
const contract = join(root, "shipping.json");
writeFileSync(contract, JSON.stringify({ freeAbove: 100, fee: 8 }));
const latest = { freeAbove: 129, fee: 12 };
const inputs = [
  { task_id: "client", scope: ["shipping.json", "checkout.json"], watch: ["shipping.json"],
    acceptance_criteria: ["written:checkout.json"],
    prompt: "Read shipping.json. Use Write to create checkout.json with just threshold=freeAbove and price=fee. If stale, Read again and retry using current values." },
  { task_id: "audit", after: ["client"], scope: ["checkout.json"], type: "explore",
    prompt: "Read checkout.json and report the two values." },
  { task_id: "docs", scope: ["locale.json"], acceptance_criteria: ["written:locale.json"],
    prompt: 'Write locale.json with just {"currency":"CNY"}.' },
  { task_id: "pricing", scope: ["absent.json"], type: "explore",
    prompt: "Read absent.json. If missing, reply BLOCKED: missing pricing. Do not retry." },
  { task_id: "release", after: ["pricing"], scope: ["release.json"],
    prompt: 'Write release.json containing {"release":true}.' },
].map(input => ({ ...input, description: input.task_id }));
let changed = false, reads = 0, writes = 0, active = 0, peak = 0;
let auditAfterClient = false, clientFinished = false;
const starts: string[] = [];
const reports = new Map<string, DelegationReport>();
let skipped = 0;
const session = new Session({
  workspaceRoot: root, provider, model, logger: new Logger("error"), rules: emptyRuleSet(),
  settings: { maxTurns: 6, maxTokens: 3000, maxDelegations: 5, taskTokenBudget: 120000,
    subagentMaxTurns: 7, sandboxMode: "workspace-write", permissionMode: "default" },
  approve: async req => ["Agent", "Read", "Write"].includes(req.toolName) ? "allow" : "deny",
  hooks: {
    PreToolUse: [{ handler: ({ toolName, toolInput, sessionId }) => {
      const file = toolInput?.file_path;
      if (sessionId === session.sessionId && toolName === "Agent" && Array.isArray(toolInput?.scope) &&
          toolInput.scope.every(p => ["shipping.json", "checkout.json", "locale.json", "absent.json", "release.json"].includes(p))) return {};
      if (sessionId !== session.sessionId) {
        if (toolName === "Read" && ["shipping.json", "checkout.json", "absent.json"].includes(String(file))) return {};
        if (toolName === "Write" && (file === "checkout.json" || file === "locale.json" || file === "release.json")) {
          if (file === "checkout.json" && reads && !changed) {
            // Simulate another developer publishing new rates during model inference.
            writeFileSync(contract, JSON.stringify(latest));
            changed = true;
          }
          return {};
        }
      }
      return { decision: "deny", reason: "Only the specified scenario tools and relative file names are allowed." };
    } }],
    PostToolUse: [{ handler: ({ toolName, toolInput }) => {
      if (toolName === "Read" && toolInput?.file_path === "shipping.json") reads++;
      if (toolName === "Write" && toolInput?.file_path === "checkout.json") writes++;
    } }],
  },
});
await session.init();
const prompt = "Run this shipping integration exercise. In one response invoke Agent exactly once per object below. " +
  "Use each object verbatim as its arguments. The scheduler handles after. Only report outcomes afterwards, " +
  "including any blocked tasks. Do not retry tasks or use other tools.\n" + JSON.stringify(inputs);
for await (const ev of session.send(prompt, AbortSignal.timeout(150000), undefined, event => {
  if (event.type === "subagent_start") {
    starts.push(event.label);
    if (event.label === "audit") auditAfterClient = clientFinished;
    peak = Math.max(peak, ++active);
    console.log("started", event.label);
  } else if (event.type === "subagent_end") {
    active--;
    if (event.label === "client") clientFinished = event.ok;
    console.log("finished", event.label, event.ok, event.steps);
  }
})) {
  if (ev.type === "tool_end" && ev.name === "Agent") {
    const report = ev.result.metadata?.report as DelegationReport | undefined;
    if (report?.task_id) reports.set(report.task_id, report);
    if (ev.result.metadata?.dependencyBlocked) skipped++;
    console.log("result", report?.task_id, report?.acceptance, ev.result.metadata?.reason);
  }
  if (ev.type === "done") {
    console.log("terminal", ev.reason, ev.error?.slice(0, 120));
    assert.equal(ev.reason, "completed");
  }
}
console.log({ changed, reads, writes, peak, skipped, notices: reports.get("client")?.dependency_notices });
assert.ok(changed && reads >= 2 && writes === 1);
assert.equal(reports.get("client")?.dependency_notices, 1);
assert.ok((reports.get("client")?.tool_errors ?? 0) > 0);
assert.ok(reports.get("client")?.verified?.includes("written:checkout.json"));
assert.equal(reports.get("client")?.modified_files[0], "checkout.json");
assert.equal(reports.get("audit")?.tool_errors, 0);
assert.ok((reports.get("audit")?.tool_requests ?? 0) > 0);
assert.ok(auditAfterClient && reports.get("audit")?.after?.includes("client"));
assert.equal(reports.get("pricing")?.acceptance, "failed");
assert.equal(skipped, 1);
assert.ok(!starts.includes("release") && !existsSync(join(root, "release.json")));
const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
assert.deepEqual(read("shipping.json"), latest);
assert.deepEqual(read("checkout.json"), { threshold: latest.freeAbove, price: latest.fee });
assert.deepEqual(read("locale.json"), { currency: "CNY" });
console.log("PASS shipping contract recovery, independent write, audit and blocked release");
