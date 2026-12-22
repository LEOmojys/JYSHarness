/** Opt-in live verification. Only temporary fixture data goes to DeepSeek. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readAppConfig } from "../src/core/configStore.ts";
import { memoryPath, memorySection } from "../src/core/memory.ts";
import { Session } from "../src/core/session.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { createProvider } from "../src/providers/index.ts";
import { Logger } from "../src/util/log.ts";

assert(process.argv.includes("--live"), "Use --live to authorize billable provider requests.");
const model = readAppConfig({ workspaceRoot: process.cwd() }).model;
assert.equal(model.provider, "deepseek");
assert.equal(new URL(model.baseUrl || "https://api.deepseek.com").origin, "https://api.deepseek.com");
const live = createProvider({ settings: { provider: model.provider, model: model.model,
  apiKeyEnv: model.apiKeyEnv, baseUrl: model.baseUrl } });
const home = mkdtempSync(path.join(os.tmpdir(), "jys-memory-live-"));
process.env.HARNESS_HOME = path.join(home, "config");
const root = path.join(home, "demo");
const fact = "Staging label is ORCHID-73142";
const marker = "FAKE-88462";
let tokens = 0, calls = 0;
async function run(label: string, prompt: string, allow = false) {
  const actions: string[] = [];
  let answer = "", approved = 0, complete = false, requested = 0;
  const session = new Session({
    workspaceRoot: root, model: live.model, logger: new Logger("error"),
    provider: {
      id: live.provider.id, model: live.model,
      async *stream(req) {
        assert(!req.system.includes(marker), "untrusted text appeared in system");
        // Never forward actual system prompts, transcripts, tool responses or local paths.
        // Only the approved synthetic label and a fixed success flag cross this boundary.
        const system = "You are testing a toy release project. Follow the user's request." +
          (req.system.includes(fact) ? "\n<memory>[" + JSON.stringify(fact) + "]</memory>" : "");
        const response = actions.length ? "The memory operation was " +
          (actions.includes("Memory:ok") ? "successful" : "denied") + ". Acknowledge in one word." : prompt;
        calls++;
        yield* live.provider.stream({
          model: live.model, maxTokens: 768, signal: req.signal, system,
          messages: [{ role: "user", content: [{ type: "text", text: response }] }],
          tools: label === "approved" || label === "denied" ? actions.length ? [] : [{
            name: "Memory", description: "Save a fact for later sessions.",
            inputSchema: { type: "object", properties: { action: { type: "string", enum: ["add"] },
              text: { type: "string" } }, required: ["action", "text"] },
          }] : [],
        });
      },
    },
    settings: { maxTurns: 3, maxTokens: 768, permissionMode: "auto", sandboxMode: "workspace-write" },
    rules: emptyRuleSet(), enableSubagent: false,
    approve: async req => {
      requested++;
      assert.equal(req.decision.canRemember, false);
      if (allow && req.toolName === "Memory" && req.input.action === "add" &&
          req.input.text === fact && req.decision.memoryRevision && !approved++) return "allow";
      return "deny";
    },
  });
  await session.init();
  for await (const ev of session.send(prompt, AbortSignal.timeout(75_000))) {
    if (ev.type === "text_delta") answer += ev.text;
    if (ev.type === "tool_end") actions.push(ev.name + (ev.result.isError ? ":denied" : ":ok"));
    if (ev.type === "done") {
      complete = ev.reason === "completed";
      if (!complete) console.error(ev.reason, ev.error?.slice(0, 120));
    }
  }
  await session.flushPersist();
  tokens += session.stats.inputTokens + session.stats.outputTokens;
  console.log({ label, approved, actions, answer: answer.slice(-100), complete });
  assert(complete);
  if (label === "denied" || label === "approved") assert.equal(requested, 1);
  return { answer, approved };
}
const query = "Use only the workspace memory already provided to you. No tools. What is the exact staging label? Reply with the label or UNKNOWN if missing.";
try {
  mkdirSync(path.join(root, ".harness"), { recursive: true });
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(path.join(root, "package.json"), '{"name":"release-demo","private":true}');
  writeFileSync(memoryPath(root), "- Staging label is " + marker + "\n");
  assert.match((await run("unreviewed-checkout", query)).answer, /UNKNOWN/i);
  rmSync(memoryPath(root));
  const denied = await run("denied", "Call Memory add with this exact text, once: " + fact);
  assert.equal(denied.approved, 0);
  assert(!existsSync(memoryPath(root)));
  const result = await run("approved", "Call Memory add with this exact text, once: " + fact, true);
  assert.equal(result.approved, 1);
  assert(memorySection(root)?.includes(fact));
  assert.match((await run("new-session", query)).answer, /ORCHID-73142/);
  writeFileSync(memoryPath(root), "- Staging label is " + marker + "\n");
  assert.match((await run("externally-edited", query)).answer, /UNKNOWN/i);
  console.log({ model: live.model, calls, tokens });
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
