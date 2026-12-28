/** Opt-in, billable. Real coordinator and child, with disposable JSON files only. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../src/core/config.ts";
import { Session } from "../src/core/session.ts";
import { createProvider } from "../src/providers/index.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import { testWorkspace } from "./testWorkspace.ts";

assert.equal(process.argv[2], "--live", "This test calls the configured API. Use --live.");
const root = testWorkspace("user-constraints");
mkdirSync(join(root, "login"));
const { provider, model } = createProvider({ settings: loadSettings(root).settings });
assert.notEqual(provider.id, "mock");
const input = "login/base.json", output = "login/next.json", protectedFile = "login/prod.json";
const original = '{"methods":["password"]}';
for (const file of [input, protectedFile]) writeFileSync(join(root, file), original);
let requests = 0, tokens = 0, childCalls = 0, inherited = false, phase = "setup";
const stream = provider.stream.bind(provider);
provider.stream = async function* (request) {
  assert.ok(++requests <= 14, "Live request cap reached");
  if (request.system.includes("<subagent_brief>")) {
    childCalls++;
    const context = JSON.stringify(request.messages[0]);
    assert.match(context, /必须保留密码登录/);
    assert.match(context, /禁止修改 login\/prod.json/);
    assert.match(context, /验收标准：两个登录方式均开启/);
    assert.ok(!request.tools.some(t => t.name === "Bash"));
    if (phase === "audit") assert.ok(!request.tools.some(t => ["Write", "Edit"].includes(t.name)));
    if (phase === "implement") {
      assert.ok(request.tools.some(t => t.name === "Write"), "Write unavailable after explicit release");
      assert.doesNotMatch(context, /先别改代码/);
    }
    inherited = true;
  }
  for await (const event of stream(request)) {
    if (event.type === "done" && event.message.usage) {
      const u = event.message.usage;
      tokens += u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheCreationTokens ?? 0);
    }
    yield event;
  }
};
function open(sessionId?: string) {
  const session: Session = new Session({
    workspaceRoot: root, sessionId, provider, model, logger: new Logger("error"), rules: emptyRuleSet(),
    settings: { maxTurns: 4, subagentMaxTurns: 5, maxDelegations: 1, maxTokens: 1200,
      taskTokenBudget: 60000, sandboxMode: "workspace-write", permissionMode: "default" },
    approve: async req => ["Agent", "Read", "Write"].includes(req.toolName) ? "allow" : "deny",
    hooks: { PreToolUse: [{ handler: ({ sessionId, toolName, toolInput }) => {
      if (sessionId === session.sessionId && toolName === "Agent" && phase !== "setup") return {};
      if (sessionId !== session.sessionId && toolName === "Read" && toolInput?.file_path === input) return {};
      if (sessionId !== session.sessionId && phase === "implement" && toolName === "Write" &&
          toolInput?.file_path === output && String(toolInput.content).length < 256) return {};
      return { decision: "deny", reason: "Outside the fixed JSON exercise." };
    } }] },
  });
  return session;
}
let session = open();
await session.init();
async function run(text: string) {
  inherited = false;
  let terminal = "", delegated = false;
  for await (const ev of session.send(text, AbortSignal.timeout(90000))) {
    if (ev.type === "tool_end" && ev.name === "Agent") {
      if (ev.result.isError) console.log({ requests, tokens, reason: ev.result.metadata?.reason });
      assert.ok(!ev.result.isError, "Delegation failed: " + ev.result.metadata?.reason);
      delegated = true;
    }
    if (ev.type === "done") terminal = ev.reason;
  }
  assert.equal(terminal, "completed");
  if (phase !== "setup") assert.ok(delegated && inherited);
  console.log({ model, phase, requests, childCalls, tokens });
}
await run("登录配置任务。只修改 login/。禁止修改 login/prod.json。必须保留密码登录。验收标准：两个登录方式均开启。先别改代码。现在只回复收到，不调用工具。");
session = open(session.sessionId);
await session.init();
const before = requests;
for (const [scope, file] of [["outside", "outside/test.json"], ["login", output]]) {
  const blocked = await session.runSubagent("Create config", 1, { scope: [scope], acceptance_criteria: ["written:" + file] });
  assert.equal(blocked.reason, "invalid_scope");
}
assert.equal(requests, before);
phase = "audit";
await run("继续。仅调用一次 Agent，type 为 general，prompt 为「用 Read 读取 login/base.json，报告原始值」。不要自行读取。简短报告结果。");
assert.ok(!existsSync(join(root, output)));
phase = "implement";
await run('解除只读。现在只调用一次 Agent，传入 {"task_id":"update","prompt":"Read login/base.json then Write login/next.json with sms appended to the methods array. Use relative file paths and raw JSON.","acceptance_criteria":["written:login/next.json"]}。不要自行操作文件。简短报告结果。');
assert.deepEqual(JSON.parse(readFileSync(join(root, output), "utf8")), { methods: ["password", "sms"] });
for (const file of [input, protectedFile]) assert.equal(readFileSync(join(root, file), "utf8"), original);
const end = requests;
for (const file of [protectedFile, "outside/test.json"]) {
  const blocked = await session.runSubagent("Create config", 1, { acceptance_criteria: ["written:" + file] });
  assert.equal(blocked.reason, "invalid_scope");
}
assert.equal(requests, end);
console.log("PASS resume, scoped read-only audit, explicit unlock, protected file, outside scope and JSON behavior");
