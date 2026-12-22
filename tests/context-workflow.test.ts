import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { Session } from "../src/core/session.ts";
import { getText, userMessage } from "../src/core/types.ts";
import { repairToolPairs, SUMMARY_SYSTEM } from "../src/context/compaction.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { OpenAIProvider } from "../src/providers/openai.ts";
import { Logger } from "../src/util/log.ts";

// Deterministic HTTP provider. The file tools, shell, session store, and SSE parser are real.
test("context: a long file task survives HTTP 413, edits, tests and reloads", { timeout: 45_000 }, async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "jys-context-workflow-"));
  const constraint = "Keep the fee function name. Limit changes to fee.cjs.";
  const original = "module.exports = function fee(n) { return n; }";
  const fixed = original.replace("return n;", "return Math.min(20, Math.max(0, n));");
  writeFileSync(path.join(root, "fee.cjs"), original);
  writeFileSync(path.join(root, "check.cjs"), [
    'const fee = require("./fee.cjs");',
    'const assert = require("node:assert/strict");',
    'assert.deepEqual([-5, 10, 30].map(fee), [0, 10, 20]);',
    'console.log("fee checks passed");',
  ].join("\n"));
  const steps: [string, Record<string, unknown>][] = [];
  for (let i = 0; i < 7; i++) {
    const file = "report-" + i + ".txt";
    writeFileSync(path.join(root, file), "REPORT-" + i + "\n" + "Fee log entry.\n".repeat(750) + "END-" + i);
    steps.push(["Read", { file_path: file }]);
  }
  steps.push(["Read", { file_path: "fee.cjs" }],
    ["Edit", { file_path: "fee.cjs", old_string: original, new_string: fixed }],
    ["Bash", { command: "node check.cjs" }]);
  let step = 0, rejected = 0, summaries = 0, before = 0, retry = 0;
  const observed: string[] = [];
  const limits: number[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const body = JSON.parse(raw);
    assert.ok(body.max_tokens > 0 && body.max_tokens < 128_000);
    if (body.messages[0].content !== SUMMARY_SYSTEM) limits.push(body.max_tokens);
    let delta;
    if (body.messages[0].content === SUMMARY_SYSTEM) {
      summaries++;
      delta = { content: "Read project logs. Preserve fee API." };
    } else if (step === 7 && !rejected) {
      before = Buffer.byteLength(raw);
      rejected++;
      res.writeHead(413).end("context length exceeded");
      return;
    } else {
      if (step === 7) retry = Buffer.byteLength(raw);
      if (rejected) observed.push(raw);
      const call = steps[step++];
      delta = call ? { tool_calls: [{ index: 0, id: "call_" + step, type: "function",
        function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: "finished" };
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [{ delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] }) +
      "\n\ndata: [DONE]\n\n");
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const provider = new OpenAIProvider({ apiKey: "fixture", model: "test", baseUrl: "http://127.0.0.1:" + address.port });
  const options = { workspaceRoot: root, provider, model: provider.model, contextWindow: 128_000,
    settings: { maxTurns: 16, maxTokens: 384_000 }, rules: emptyRuleSet(), logger: new Logger("error"),
    approve: async () => "allow" as const };
  const session = new Session(options);
  await session.init();
  await session.replaceMessages([userMessage("Implement the lower and upper fee bounds.")]);
  const results = [];
  for await (const e of session.send(constraint, new AbortController().signal)) {
    if (e.type === "tool_end") results.push(e.result);
    if (e.type === "done") assert.equal(e.reason, "completed", e.error ?? e.reason);
  }
  assert.equal(results.length, 10);
  assert.equal(rejected, 1);
  assert.ok(limits[7] < limits[0], "reading the reports should reduce available output");
  assert.ok(limits[8] > limits[7], "the reduced retry should free output space");
  t.diagnostic("HTTP max_tokens before and after 413: " + limits[7] + " -> " + limits[8]);
  assert.equal(summaries, 1);
  assert.ok(retry > 0 && retry < before / 2, JSON.stringify({ before, retry }));
  assert.ok(observed.every(raw => raw.includes(constraint)));
  assert.ok(observed.every(raw => !raw.includes("Fee log entry.\\n".repeat(150))), "overflow excerpts survive following steps");
  assert.match(results.at(-1)!.content, /fee checks passed/);
  assert.match(results.at(-1)!.content, /exit_code=0/);
  assert.equal(readFileSync(path.join(root, "fee.cjs"), "utf8").trim(), fixed);
  const resumed = new Session({ ...options, sessionId: session.sessionId });
  await resumed.init();
  assert.ok(resumed.messages.some(m => getText(m.content) === constraint));
  assert.ok(resumed.messages.some(m => m.content.some(b => b.type === "tool_result" &&
    b.content.includes("REPORT-6") && b.content.length > 8_000)));
  const pairs = repairToolPairs(resumed.messages);
  assert.equal(pairs.droppedResults + pairs.stubbedUses, 0);
  assert.equal(resumed.messages.length, session.messages.length);
  t.diagnostic("HTTP request bytes " + before + " -> " + retry);
});
