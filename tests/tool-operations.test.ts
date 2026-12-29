import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { Session, type SessionOptions } from "../src/core/session.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { addRules, emptyRuleSet, parseRule } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import { McpClient } from "../src/mcp/client.ts";
import { McpHost, mcpToolsFor } from "../src/mcp/tools.ts";
import { WriteTool } from "../src/tools/fsTools.ts";
import type { Tool, ToolResult } from "../src/tools/types.ts";

const logger = new Logger("error");
const action = { name: "CreateTicket", input: { title: "first", label: "urgent" } };
const reordered = { ...action, input: { label: "urgent", title: "first" } };
const done = { text: "done" };
const run = { toolCalls: [action] };
const repeat = { toolCalls: [reordered] };
const markers = (root: string) => readdirSync(join(root, ".harness", "sessions")).filter(f => f.includes(".operation-"));

function ticket(call: Tool["call"]): Tool {
  return {
    name: action.name, description: "create a ticket", isReadOnly: false,
    inputSchema: { type: "object" }, isConcurrencySafe: () => true, call,
  };
}

async function open(root: string, tool: Tool, turns: MockTurn[], options: Partial<SessionOptions> = {}) {
  const session = new Session({
    workspaceRoot: root, model: "mock", provider: new MockProvider(turns), logger,
    settings: { permissionMode: "bypassPermissions", sandboxMode: "workspace-write", maxTurns: 10 },
    rules: emptyRuleSet(), approve: async () => "deny", enableSubagent: true, ...options,
  });
  session.setExtensionTools([tool]);
  await session.init();
  return session;
}

async function send(session: Session) {
  const results: ToolResult[] = [];
  for await (const ev of session.send("work", AbortSignal.timeout(15000))) {
    if (ev.type === "tool_end") results.push(ev.result);
    if (ev.type === "done") assert.equal(ev.reason, "completed");
  }
  return results;
}

test("same-batch races and later model turns cannot repeat an external success, a new user task can", async () => {
  const root = testWorkspace("operation-success");
  const ids: string[] = [];
  const tool = ticket(async (_, ctx) => {
    ids.push(ctx.operationId!);
    return { content: "created" };
  });
  const session = await open(root, tool, [{ toolCalls: [action, reordered] }, repeat, done, run, done]);
  const results = await send(session);
  assert.equal(ids.length, 1);
  assert.equal(results.filter(r => !r.isError).length, 1);
  assert.equal(results.length, 3);
  const concurrent = results.slice(0, 2);
  assert.equal(concurrent.find(r => r.isError)?.metadata?.replayBlocked, true);
  assert.equal(concurrent.find(r => !r.isError)?.content, "created");
  assert.match(results[2].content, /已成功/);
  await send(session);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(markers(root), []);
});

test("a timed-out write stays uncertain after resume, requires fresh one-off approval and retains its operation ID", async () => {
  const root = testWorkspace("operation-resume");
  const ids: string[] = [];
  const tool = ticket(async (_, ctx) => {
    ids.push(ctx.operationId!);
    if (ids.length === 1) return new Promise(() => {});
    return { content: "ok" };
  });
  tool.timeoutMs = 30;
  const first = await open(root, tool, [run, repeat, done]);
  const results = await send(first);
  assert.equal(results[0].metadata?.outcomeUnknown, true);
  assert.match(results[1].content, /可能已生效/);
  assert.equal(ids.length, 1);
  const files = markers(root);
  assert.equal(files.length, 1);
  const raw = readFileSync(join(root, ".harness", "sessions", files[0]), "utf8");
  assert.doesNotMatch(raw, /urgent|first|CreateTicket/);
  let asked = 0;
  const resumed = await open(root, tool, [repeat, run, done, repeat, done], {
    sessionId: first.sessionId, approve: async ({ decision }) => {
      assert.equal(decision.canRemember, false);
      assert.equal(decision.reason, "uncertain_retry");
      assert.match(decision.message, /重试/);
      return ++asked === 1 ? "always" : "allow";
    },
  });
  await send(resumed);
  assert.equal(asked, 1);
  assert.equal(ids.length, 1);
  assert.equal((await send(resumed))[0].content, "ok");
  assert.equal(asked, 2);
  assert.deepEqual(ids, [ids[0], ids[0]]);
  assert.match(ids[0], /^[a-f0-9-]{36}$/);
  assert.deepEqual(markers(root), []);
});

test("a definite non-dispatch allows correction, but an ambiguous provider error blocks replay", async () => {
  const root = testWorkspace("operation-errors");
  let calls = 0;
  const session = await open(root, ticket(async () => {
    if (++calls === 1) return { content: "not dispatched", isError: true, metadata: { outcomeUnknown: false } };
    return { content: "gateway failed after dispatch", isError: true };
  }), [run, run, repeat, done]);
  const results = await send(session);
  assert.equal(calls, 2);
  assert.equal(results[1].metadata?.outcomeUnknown, true);
  assert.match(results[2].content, /可能已生效/);
});

test("an abrupt host exit after the effect leaves a durable guard even without a result message", async () => {
  const root = testWorkspace("operation-crash");
  const sessionId = "crashed";
  const script = `
    import { Session } from "./src/core/session.ts";
    import { MockProvider } from "./src/providers/mock.ts";
    import { Logger } from "./src/util/log.ts";
    import { emptyRuleSet } from "./src/permissions/rules.ts";
    import { appendFileSync } from "node:fs";
    import { join } from "node:path";
    const root = process.argv[1];
    const session = new Session({ sessionId: "crashed", workspaceRoot: root, model: "mock",
      settings: { permissionMode: "bypassPermissions", sandboxMode: "workspace-write" },
      provider: new MockProvider([${JSON.stringify(run)}]), logger: new Logger("error"),
      rules: emptyRuleSet(), approve: async () => "deny" });
    session.setExtensionTools([{ name: "CreateTicket", description: "create", isReadOnly: false,
      inputSchema: { type: "object" }, isConcurrencySafe: () => false,
      async call() { appendFileSync(join(root, "effect.txt"), "created"); process.exit(17); } }]);
    await session.init();
    for await (const ev of session.send("work", new AbortController().signal)) {}
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, root], {
    timeout: 15_000, encoding: "utf8", windowsHide: true,
  });
  assert.equal(child.status, 17, child.stderr || child.error?.message || "test child did not reach the write");
  assert.equal(readFileSync(join(root, "effect.txt"), "utf8"), "created");
  let calls = 0, asks = 0;
  const session = await open(root, ticket(async () => {
    calls++;
    return { content: "duplicate" };
  }), [repeat, done], { sessionId, approve: async () => { asks++; return "deny"; } });
  await send(session);
  assert.equal(asks, 1);
  assert.equal(calls, 0);
});

test("a child and parent share unresolved effects, distinct arguments are independent", async () => {
  const root = testWorkspace("operation-child");
  const calls: string[] = [];
  const session = await open(root, ticket(async input => {
    calls.push(String(input.title));
    throw Error("reply lost");
  }), [
    { toolCalls: [{ name: "Agent", input: { prompt: "create ticket" } }] },
    run, done, repeat, { toolCalls: [{ ...action, input: { title: "second" } }] }, done,
  ]);
  const results = await send(session);
  assert.match(results[1].content, /可能已生效/);
  assert.deepEqual(calls, ["first", "second"]);
  assert.equal(markers(root).length, 2);
  await session.store.remove(session.sessionId);
  assert.deepEqual(markers(root), []);
});

test("a new shell description or timeout does not bypass an unknown command result", async () => {
  const root = testWorkspace("operation-command");
  const request = (description: string, timeout_ms: number) => ({
    toolCalls: [{ name: "Bash", input: { command: "npm run deploy", description, timeout_ms } }],
  });
  const session = await open(root, ticket(async () => ({ content: "" })), [request("start", 100), request("again", 500), done]);
  let calls = 0;
  session.tools = session.tools.map(t => t.name !== "Bash" ? t : { ...t, async call() {
    calls++;
    throw Error("disconnected");
  } });
  const results = await send(session);
  assert.match(results[1].content, /可能已生效/);
  assert.equal(calls, 1);
});

test("a confirmed local commit can be reconciled after a lost tool return", async () => {
  const root = testWorkspace("operation-file");
  const session = await open(root, ticket(async () => ({ content: "" })), [
    { toolCalls: [{ name: "Write", input: { file_path: "file.txt", content: "ok" } }] }, done,
  ]);
  session.tools = session.tools.map(t => t.name !== "Write" ? t : { ...t, async call(input, ctx) {
    await WriteTool.call(input, ctx);
    throw Error("after rename");
  } });
  const [result] = await send(session);
  assert.equal(result.metadata?.reconciled, true);
  assert.equal(readFileSync(join(root, "file.txt"), "utf8"), "ok");
  assert.deepEqual(markers(root), []);
});

test("damaged pending state and a no-approval policy both fail closed", async () => {
  const root = testWorkspace("operation-fail-closed");
  let calls = 0, asks = 0;
  const session = await open(root, ticket(async () => {
    calls++;
    throw Error("connection lost");
  }), [run, done, repeat, done, run, done], {
    settings: { permissionMode: "bypassPermissions", approvalPolicy: "never" },
    approve: async () => { asks++; return "allow"; },
  });
  await send(session);
  assert.match((await send(session))[0].content, /不允许审批/);
  writeFileSync(join(root, ".harness", "sessions", markers(root)[0]), "{");
  assert.match((await send(session))[0].content, /操作记录/);
  assert.equal(calls, 1);
  assert.equal(asks, 0);
});

test("real MCP child writes once then exits before replying, even across model replay and resume", async t => {
  const root = testWorkspace("operation-mcp");
  const server = join(root, "mcp.cjs");
  const records = join(root, "tickets.jsonl");
  writeFileSync(server, `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "tools/call") {
        require("node:fs").appendFileSync("tickets.jsonl", JSON.stringify(params) + "\\n");
        process.exit(1);
      }
      if (id) console.log(JSON.stringify({ id, jsonrpc: "2.0",
        result: method === "tools/list" ? { tools: [{ name: "create" }] } : {} }));
    });`);
  const connect = () => McpClient.connect("issues", { command: process.execPath, args: [server], cwd: root }, logger);
  const host = new McpHost("issues", await connect(), connect, logger);
  t.after(() => host.close());
  const [tool] = mcpToolsFor(host);
  const create = { toolCalls: [{ name: tool.name, input: { title: "login" } }] };
  const rules = addRules(emptyRuleSet(), [parseRule(tool.name, "allow", "user")!]);
  const first = await open(root, tool, [create, create, done], { rules });
  const results = await send(first);
  const resumed = await open(root, tool, [create, done], { sessionId: first.sessionId, rules });
  assert.equal((await send(resumed))[0].isError, true);
  const lines = readFileSync(records, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const params = JSON.parse(lines[0]);
  assert.deepEqual(params.arguments, { title: "login" });
  assert.equal(params._meta["jysharness/operationId"], results[0].metadata?.operationId);
  assert.equal(host.restarts, 0);
});
