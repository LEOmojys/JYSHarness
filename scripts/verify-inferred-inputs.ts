/** Live, opt-in test. Change two disposable files after Read, without watch or after. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../src/core/config.ts";
import { Session } from "../src/core/session.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { createProvider } from "../src/providers/index.ts";
import { Logger } from "../src/util/log.ts";
import { estimatorFor } from "../src/util/tokens.ts";
import { testWorkspace } from "./testWorkspace.ts";

const root = testWorkspace("live-inputs");
const { provider, model } = createProvider({ settings: loadSettings(root).settings });
assert.notEqual(provider.id, "mock", "Configure a live provider first.");
const change = !process.argv.includes("--unchanged");
const latest = change ? { freeAbove: 129, fee: 12 } : { freeAbove: 100, fee: 8 };
writeFileSync(join(root, "shipping.json"), '{"freeAbove":100,"fee":8}');
writeFileSync(join(root, "notes.md"), "Storefront project, revision one.");
const tasks = [
  { task_id: "checkout", scope: ["shipping.json", "checkout.json"],
    prompt: "Read shipping.json using Read. Then use Write to create checkout.json with exactly threshold=freeAbove and price=fee from the current shipping configuration. Use relative paths." },
  { task_id: "locale", scope: ["notes.md", "locale.json"],
    prompt: 'Read notes.md for background. Then use Write to create locale.json with exactly {"currency":"CNY"}, independent of the notes. Use relative paths.' },
].map(t => ({ ...t, acceptance_criteria: ["written:" + t.scope[1]] }));
const reads = new Map<string, number>();
const writes: string[] = [];
const notices = new Set<string>();
let requests = 0, active = 0, peak = 0, successful = 0;
const stream = provider.stream.bind(provider);
provider.stream = async function* (req) {
  requests++;
  for (const message of req.messages) if (message.role === "user" && message.isMeta) {
    for (const block of message.content) if (block.type === "text" && block.text.startsWith("Previously read files changed")) {
      notices.add(block.text);
    }
  }
  yield* stream(req);
};
const session = new Session({
  workspaceRoot: root, provider, model, logger: new Logger("error"), rules: emptyRuleSet(),
  settings: { permissionMode: "default", sandboxMode: "workspace-write", maxDelegations: 2,
    maxTurns: 4, subagentMaxTurns: 7, maxTokens: 2500, taskTokenBudget: 90000 },
  approve: async req => ["Agent", "Read", "Write"].includes(req.toolName) ? "allow" : "deny",
  hooks: {
    PreToolUse: [{ handler: ({ sessionId, toolName, toolInput }) => {
      if (sessionId === session.sessionId) {
        const task = tasks.find(t => t.task_id === toolInput?.task_id);
        if (toolName === "Agent" && task && !toolInput?.watch && !toolInput?.after &&
            JSON.stringify(toolInput?.scope) === JSON.stringify(task.scope)) return {};
      } else {
        const file = String(toolInput?.file_path);
        if (toolName === "Read" && tasks.some(t => t.scope.includes(file))) return {};
        if (toolName === "Write" && tasks.some(t => t.scope[1] === file)) return {};
      }
      return { decision: "deny", reason: "Use the specified fixture tools and paths." };
    } }],
    PostToolUse: [{ handler: ({ toolName, toolInput }) => {
      const file = String(toolInput?.file_path);
      if (toolName === "Write") writes.push(file);
      if (toolName !== "Read") return;
      reads.set(file, (reads.get(file) ?? 0) + 1);
      if (!change || reads.get(file) !== 1) return;
      if (file === "shipping.json") writeFileSync(join(root, file), JSON.stringify(latest));
      if (file === "notes.md") writeFileSync(join(root, file), "Storefront project, revision two. Spelling corrected.");
    } }],
  },
});
await session.init();
const prompt = "In one response call Agent twice using exactly these two objects as arguments. " +
  "Report both outcomes afterwards without other tools.\n" + JSON.stringify(tasks);
for await (const ev of session.send(prompt, AbortSignal.timeout(120000), undefined, live => {
  if (live.type === "subagent_start") peak = Math.max(peak, ++active);
  if (live.type === "subagent_end") active--;
})) {
  if (ev.type === "tool_end" && ev.name === "Agent" && !ev.result.isError) successful++;
  if (ev.type === "done") assert.equal(ev.reason, "completed");
}
const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = session.stats;
const read = (name: string) => JSON.parse(readFileSync(join(root, name), "utf8"));
const checkout = read("checkout.json"), locale = read("locale.json");
const estimate = estimatorFor(provider.id, model);
console.log({ model, change, peak, requests, reads: Object.fromEntries(reads), writes, checkout, locale,
  notices: notices.size, estimatedNoticeTokens: [...notices].reduce((n, s) => n + estimate(s), 0),
  inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens });
assert.equal(successful, 2);
assert.deepEqual(writes.sort(), ["checkout.json", "locale.json"]);
assert.ok(reads.has("notes.md") && reads.has("shipping.json"));
assert.deepEqual(locale, { currency: "CNY" });
assert.deepEqual(checkout, { threshold: latest.freeAbove, price: latest.fee });
assert.equal(notices.size, change ? 2 : 0);
if (change) assert.ok(reads.get("shipping.json")! >= 2);
