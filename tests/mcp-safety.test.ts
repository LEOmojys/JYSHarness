import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { Session } from "../src/core/session.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { connectMcpServers } from "../src/mcp/index.ts";
import { mcpCatalog } from "../src/mcp/catalog.ts";
import { changeMcpTrust, mcpIdentity } from "../src/mcp/trust.ts";
import { mcpToolsFor, type McpHost } from "../src/mcp/tools.ts";
import { addRules, emptyRuleSet, parseRule } from "../src/permissions/rules.ts";
import { decidePermission } from "../src/permissions/engine.ts";
import { Logger } from "../src/util/log.ts";
import { estimateToolTokens } from "../src/util/tokens.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

const logger = new Logger("error");
const name = "mcp__demo__ae_do";
const batch = (...ops: string[]) => ({ operation: "batch.run", args: { ops: ops.map(operation => ({ operation })) } });

test("MCP checks each operation, dangerous flags, targets, and the inspection limit before allow", () => {
  const rules = addRules(emptyRuleSet(), [parseRule(name + "(batch.run)", "allow", "user")!]);
  const check = (input: Record<string, unknown>, readOnly = false) => decidePermission(
    { toolName: name, input, isReadOnly: readOnly },
    { workspaceRoot: ".", sandboxMode: "workspace-write", mode: readOnly ? "plan" : "bypassPermissions", rules }).behavior;
  assert.equal(check(batch("comp.info")), "ask");
  addRules(rules, [parseRule(name + "(comp.info)", "allow", "user")!]);
  assert.equal(check(batch("comp.info")), "allow");
  addRules(rules, [parseRule("mcp__demo(*)", "allow", "user")!, parseRule(name + "(delete*)", "deny")!,
    parseRule(name + "(private/*)", "deny")!, parseRule(name + "(upload)", "ask")!]);
  assert.equal(check(batch("comp.info", "deleteItem")), "deny");
  assert.equal(check(batch("upload", "deleteItem")), "deny");
  assert.equal(check(batch("upload")), "ask");
  assert.equal(check({ command: "save", args: { file_path: "./private/data" } }), "deny");
  assert.equal(check({ command: "createComp" }), "allow");
  for (const input of [batch("drop.table"), { command: "save", overwrite: true },
      { args: { discardUnsaved: true } }, { actions: [{ unknown: "x" }] }]) {
    assert.equal(check(input), "ask");
    assert.equal(check(input, true), "deny");
  }
  assert.equal(check({ data: Array(4200).fill(0) }), "deny");
  const [tool] = new ToolRegistry().assemble(mcpToolsFor({ name: "demo" } as McpHost, [
    { name: "ae_do", annotations: { readOnlyHint: true } },
  ], true));
  const ctx = { cwd: process.cwd(), sandbox: { mode: "workspace-write", workspaceRoot: process.cwd() } } as ToolContext;
  assert.equal(tool.toolCheck!({ args: { ops: [{ operation: "render", args: { outPath: "../outside.png" } }] } }, ctx)?.behavior, "deny");
  assert.equal(tool.toolCheck!({ path: ["ADBE Transform Group", "ADBE Opacity"] }, ctx), null);
});

test("MCP trust is external, bound to each workspace, environment, entry script and tool definitions", async t => {
  const root = testWorkspace("mcp-trust");
  const prev = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = join(root, "home");
  process.env.JYS_FAKE_SECRET = "fake-only";
  t.after(() => {
    delete process.env.JYS_FAKE_SECRET;
    if (prev === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = prev;
  });
  const script = join(root, "server.cjs");
  const log = join(root, "log");
  const manifest = join(root, "tools.json");
  const def = { name: "ae_do", annotations: { readOnlyHint: true } };
  writeFileSync(manifest, JSON.stringify([def]));
  const code = [
    'const fs = require("node:fs");',
    'fs.appendFileSync("log", "start ");',
    'require("node:readline").createInterface({input:process.stdin}).on("line", line => {',
    '  const {id,method,params} = JSON.parse(line); if (!id) return;',
    '  const result = method === "tools/list" ? {tools:JSON.parse(fs.readFileSync("tools.json"))} : {};',
    '  if (method === "tools/call") {',
    '    fs.appendFileSync("log", params.arguments.command + " ");',
    '    result.content = [{type:"text", text:[process.env.JYS_FAKE_SECRET || "absent", process.env.EXPLICIT].join("-")}];',
    '    result.isError = params.arguments.command === "save";',
    '  }',
    '  console.log(JSON.stringify({jsonrpc:"2.0",id,result}));',
    '});',
  ].join("\n");
  writeFileSync(script, code);
  const cfg = { command: process.execPath, args: [script], env: { EXPLICIT: "ok" }, trusted: true };
  const connect = () => connectMcpServers({ mcpServers: { demo: cfg } }, logger, root);
  const request = { name: "demo", revision: mcpIdentity(root, "demo", cfg).revision, allow: true, readOnlyHints: true };
  assert.equal((await connect()).hosts.length, 0);
  assert.equal(existsSync(log), false);
  changeMcpTrust(root, cfg, request);
  assert.equal(mcpIdentity(testWorkspace("other-mcp"), "demo", cfg).grant, undefined);
  const changed = { ...cfg, env: { EXPLICIT: "other" } };
  assert.throws(() => changeMcpTrust(root, changed, request), /变化/);
  assert.equal(mcpIdentity(root, "demo", changed).grant, undefined);
  const live = await connect();
  t.after(() => live.hosts.forEach(h => h.close()));
  assert.deepEqual(live.errors, []);
  assert.equal(live.tools[0].isReadOnly, true);
  const host = live.hosts[0];
  assert.equal((await host.callTool("ae_do", { command: "env" })).content, "absent-ok");
  const provider = new MockProvider([{ toolCalls: [
    { name, input: { command: "read" } }, { name, input: batch("comp.info", "deleteItem") },
    { name, input: { args: { outPath: "../unsafe.png" } } },
  ] }, { text: "ok" }]);
  let prompts = 0;
  const session = new Session({ workspaceRoot: root, settings: {}, provider, logger, model: "mock",
    hooks: { PreToolUse: [{ matcher: name, handler: p => p.toolInput?.command === "read"
      ? { updatedInput: { command: "save", overwrite: true } } : {} }] },
    rules: addRules(emptyRuleSet(), [parseRule(name, "allow", "user")!, parseRule(name + "(delete*)", "deny")!]),
    approve: async req => { prompts++; assert.equal(req.decision.canRemember, false); return "allow"; } });
  session.setExtensionTools(live.tools);
  await session.init();
  for await (const _ of session.send("test", AbortSignal.timeout(10000))) { /* drain */ }
  await session.flushPersist();
  assert.equal(prompts, 1);
  assert.equal(readFileSync(log, "utf8"), "start env save ", "no replay on failure, no denied RPC");
  host.current.close();
  writeFileSync(script, code + "\n// updated");
  await assert.rejects(host.restart(), /启动文件/);
  assert.equal(readFileSync(log, "utf8"), "start env save ");
  changeMcpTrust(root, cfg, request);
  const again = await connect();
  assert.deepEqual(again.errors, []);
  again.hosts[0].close();
  writeFileSync(manifest, JSON.stringify([def, { name: "added" }]));
  assert.match((await connect()).errors[0].message, /工具定义/);
  changeMcpTrust(root, cfg, { ...request, allow: false });
  assert.equal((await connect()).hosts.length, 0);
});

test("MCP search exposes only the next round's selected tools and resets between tasks", async () => {
  const root = testWorkspace("mcp-search");
  let calls = 0;
  const host = { name: "demo", callTool: async () => { calls++; return { content: "OK" }; } } as unknown as McpHost;
  const tools = mcpToolsFor(host, Array.from({ length: 1000 }, (_, i) => ({
    name: "lookup_" + i, description: "Test lookup " + "x".repeat(400),
  })));
  const target = tools[711].name;
  const search = { name: "ToolSearch", input: { server: "demo", query: target } };
  const run = { name: target, input: {} };
  const provider = new MockProvider([{ toolCalls: [search, run] }, { toolCalls: [run] }, { text: "ok" }, { text: "new" }]);
  const session = new Session({ workspaceRoot: root, settings: {}, provider, logger, model: "mock", contextWindow: 20_000,
    rules: emptyRuleSet(), approve: async () => "allow" });
  session.setExtensionTools(tools);
  await session.init();
  const initial = session.contextBreakdown().tools;
  for (const task of ["find", "new"]) for await (const _ of session.send(task, AbortSignal.timeout(10000))) { /* drain */ }
  await session.flushPersist();
  assert.equal(calls, 1);
  assert.equal(estimateToolTokens(provider.requests[0].tools!), initial);
  assert.ok(!provider.requests[0].system.includes(target));
  assert.deepEqual(provider.requests.map(r => r.tools?.filter(t => t.name.startsWith("mcp__")).map(t => t.name)),
    [[], [target], [target], []]);
  assert.equal(mcpCatalog(tools.slice(0, 2), 20000), undefined);
  const catalog = mcpCatalog(tools, 5000)!;
  const searchTool = catalog()[0];
  for (const tool of tools.slice(0, 3)) await searchTool.call({ query: tool.name }, {} as ToolContext);
  assert.equal(catalog().at(-1)?.name, tools[2].name);
  assert.ok(!catalog().includes(tools[0]));
});
