import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { listenHttp } from "../src/server/http.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { McpClient } from "../src/mcp/client.ts";
import { mcpToolsFor, type McpHost } from "../src/mcp/tools.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { connectMcpServers } from "../src/mcp/index.ts";
import { changeMcpTrust, mcpIdentity } from "../src/mcp/trust.ts";
import { mcpEndpoint } from "../src/mcp/http.ts";
import { loadSettings } from "../src/core/config.ts";
import { describeConfig, saveAppConfig, workspaceSettingsPath } from "../src/core/configStore.ts";
import { Session } from "../src/core/session.ts";
import { Logger } from "../src/util/log.ts";
import { microcompact } from "../src/context/compaction.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { toWire as openai } from "../src/providers/openai.ts";
import { toWire as anthropic } from "../src/providers/anthropic.ts";
import { decidePermission, ordinaryPrompt, type DecisionContext } from "../src/permissions/engine.ts";
import { addRules, emptyRuleSet, parseRule } from "../src/permissions/rules.ts";

const logger = new Logger("error");
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7p8AAAAASUVORK5CYII=";
const image = { type: "image", mimeType: "image/png", data: png };

test("rendered files require explicit, separate image approval and output paths are guarded", async () => {
  const root = testWorkspace("mcp-render");
  const input = { file_path: join(root, "preview.png"), as_image: true };
  writeFileSync(input.file_path, Buffer.from(png, "base64"));
  for (const allow of [false, true]) {
    const provider = new MockProvider([{ toolCalls: [{ name: "Read", input }] }, { text: "done" }]);
    let prompts = 0;
    const session = new Session({ workspaceRoot: root, provider, model: "mock", logger, rules: emptyRuleSet(),
      settings: { permissionMode: "bypassPermissions" }, approve: async req => {
        prompts++;
        assert.equal(req.decision.canRemember, false);
        assert.equal(ordinaryPrompt(req.decision), false);
        return allow ? "allow" : "deny";
      } });
    await session.init();
    for await (const ev of session.send("inspect", AbortSignal.timeout(5000))) {
      if (ev.type === "tool_end") assert.equal(Boolean(ev.result.isError), !allow);
    }
    assert.equal(prompts, 1);
    assert.equal(JSON.stringify(provider.requests[1].messages).includes(png), allow);
    await session.flushPersist();
  }
  const host = { name: "imt", serverInfo: {} } as McpHost;
  const [tool] = new ToolRegistry().assemble(mcpToolsFor(host, [{
    name: "render", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { outPath: { type: "string" } } },
  }], true));
  assert.equal(tool.isReadOnly, false);
  assert.equal(tool.retries, 0);
  const ctx = { cwd: root, sandbox: { mode: "workspace-write", workspaceRoot: root } } as ToolContext;
  assert.equal(tool.toolCheck!({ outPath: "../elsewhere.png" }, ctx)?.behavior, "deny");
});

test("MCP HTTP: secret binding, session headers, SSE chunks, multimodal turn and compaction", async t => {
  const root = testWorkspace("mcp-http");
  const prev = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = join(root, "home");
  t.after(() => { if (prev === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = prev; });
  const token = "test-only-mcp-secret";
  let initialized = false, cancelled = false, calls = 0;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end(token);
    if (req.method === "DELETE") return res.writeHead(204).end();
    let body = "";
    for await (const part of req) body += part;
    const { id, method, params } = JSON.parse(body);
    const reply = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
    res.setHeader("Content-Type", "application/json");
    if (method === "initialize") {
      res.setHeader("Mcp-Session-Id", "abc");
      return res.end(reply({ protocolVersion: "2025-06-18" }));
    }
    if (req.headers["mcp-session-id"] !== "abc" || req.headers["mcp-protocol-version"] !== "2025-06-18") {
      return res.writeHead(400).end();
    }
    if (method === "notifications/initialized") { initialized = true; return res.writeHead(202).end(); }
    if (!initialized) return res.writeHead(409).end();
    if (method === "notifications/cancelled") { cancelled = true; return res.writeHead(202).end(); }
    if (method === "tools/list") return res.end(reply({ tools: [{ name: "capture", annotations: { readOnlyHint: true } }] }));
    calls++;
    if (params.name === "wait") return;
    if (params.name === "expired") return res.writeHead(404).end();
    if (params.name === "invalid") return res.end(reply({ content: [
      { ...image, data: "not an image" }, { ...image, mimeType: "image/jpeg" }, { ...image, data: "A".repeat(4_200_000) },
    ] }));
    if (params.name === "json") return res.end(reply({ structuredContent: { only: 42 } }));
    if (params.name === "both") return res.end(reply({
      content: [{ type: "text", text: "preview" }, { type: "text", text: '{"x":0}' },
        { type: "text", text: JSON.stringify({ y: ["中文"], x: 1 }, null, 2) }],
      structuredContent: { x: 1, y: ["中文"] },
    }));
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.write(': keep-alive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n');
    const bytes = Buffer.from("data: " + reply({ content: [{ type: "text", text: "预览" }, image],
      structuredContent: { width: 1, password: "secret-data" } }) + "\r\n\r\n");
    const cut = bytes.indexOf("预") + 1;
    res.write(bytes.subarray(0, cut));
    setTimeout(() => res.write(bytes.subarray(cut)), 10); // The client must not wait for EOF.
  });
  await listenHttp(server, 0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/mcp";
  const cfg = saveAppConfig(root, { scope: "workspace", mcpServers: [{ name: "ae", url, token, images: true }] });
  assert.ok(!JSON.stringify(describeConfig(root)).includes(token));
  assert.ok(!readFileSync(workspaceSettingsPath(root), "utf8").includes(token));
  saveAppConfig(root, { scope: "workspace", mcpServers: cfg.mcpServers });
  await assert.rejects(McpClient.connect("ae", { url: url + "/other", auth: true }, logger), /令牌/);
  await assert.rejects(McpClient.connect("ae", { url }, logger), e => String(e).includes("401") && !String(e).includes(token));
  const settings = loadSettings(root).settings;
  const saved = settings.mcpServers!.ae;
  assert.equal((await connectMcpServers(settings, logger, root)).hosts.length, 0);
  changeMcpTrust(root, saved, { name: "ae", revision: mcpIdentity(root, "ae", saved).revision, allow: true });
  const mcp = await connectMcpServers(settings, logger, root);
  t.after(() => mcp.hosts.forEach(host => host.close()));
  assert.deepEqual(mcp.errors, []);
  const provider = new MockProvider([{ toolCalls: [{ name: "mcp__ae__capture", input: {} }] }, { text: "done" }]);
  const session = new Session({ workspaceRoot: root, provider, model: "mock", settings: {}, logger,
    rules: emptyRuleSet(), approve: async () => "allow" });
  session.setExtensionTools(mcp.tools);
  await session.init();
  for await (const ev of session.send("capture", AbortSignal.timeout(10000))) {
    if (ev.type === "tool_end") assert.ok(!JSON.stringify(ev).includes(png));
  }
  const messages = provider.requests[1].messages;
  const result = messages.flatMap(m => m.content).find(b => b.type === "tool_result")!;
  assert.match(result.content, /预览/);
  assert.match(result.content, /"width":1/);
  assert.ok(!result.content.includes("secret-data"));
  assert.equal(result.images?.[0].data, png);
  assert.ok(JSON.stringify(openai(messages, "")).includes("data:image/png;base64," + png));
  assert.ok(JSON.stringify(anthropic(messages)).includes(png));
  assert.ok(!JSON.stringify(microcompact(messages, 0).messages).includes(png));
  const client = mcp.clients[0];
  assert.equal((await client.callTool("json", {})).content, '{"only":42}');
  assert.equal((await client.callTool("both", {})).content, 'preview\n{"x":0}\n{"x":1,"y":["中文"]}');
  assert.equal((await client.callTool("invalid", {})).images, undefined);
  const textOnly = await McpClient.connect("ae", { url, auth: true }, logger);
  try { assert.equal((await textOnly.callTool("capture", {})).images, undefined); } finally { textOnly.close(); }
  await assert.rejects(client.callTool("wait", {}, 100), /timed out/);
  for (let i = 0; i < 40 && !cancelled; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(cancelled);
  const before = calls;
  await assert.rejects(mcp.hosts[0].callTool("expired", {}), /404/);
  assert.equal(calls, before + 1);
  assert.equal(client.alive, false);
  assert.equal((await mcp.hosts[0].callTool("json", {})).content, '{"only":42}');
  assert.equal(mcp.hosts[0].restarts, 1);
  await session.flushPersist();
});

test("MCP HTTP shutdown cancels outstanding calls and waits for session cleanup once", async t => {
  const calls: number[] = [], cancelled: number[] = [], deleted: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      await new Promise(resolve => setTimeout(resolve, 40));
      deleted.push(String(req.headers["mcp-session-id"]));
      return res.writeHead(204).end();
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (method === "tools/call") { calls.push(id); return; }
    if (method === "notifications/cancelled") cancelled.push(params.requestId);
    if (id === undefined) return res.writeHead(202).end();
    if (req.url === "/session" && method === "initialize") res.setHeader("Mcp-Session-Id", "remote");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: method === "initialize"
      ? { protocolVersion: "2025-06-18" } : { tools: [{ name: "wait" }] } }));
  });
  await listenHttp(server, 0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  for (const path of ["/session", "/stateless"]) {
    const client = await McpClient.connect("demo", { url: base + path }, logger);
    const before = calls.length;
    const pending = assert.rejects(client.callTool("wait", {}, 5000), /aborted/);
    for (let i = 0; i < 100 && calls.length === before; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(calls.length, before + 1);
    await Promise.all([client.close(), client.close(), pending]);
    assert.deepEqual(deleted, ["remote"]);
    if (path === "/stateless") assert.equal(cancelled.at(-1), calls.at(-1));
  }
});

test("MCP external operations require specific consent and cannot escape read-only policy", () => {
  const toolName = "mcp__vision__ae_project";
  const req = { toolName, isReadOnly: false, input: { command: "save" } };
  const ctx: DecisionContext = { mode: "bypassPermissions", sandboxMode: "workspace-write", workspaceRoot: ".", rules: emptyRuleSet() };
  const decision = decidePermission(req, ctx);
  assert.equal(decision.behavior, "ask");
  assert.equal(ordinaryPrompt(decision), false);
  assert.equal(decidePermission(req, { ...ctx, approvalPolicy: "never" }).behavior, "deny");
  addRules(ctx.rules, [parseRule(toolName, "allow", "project")!]);
  assert.equal(decidePermission(req, ctx).behavior, "ask");
  ctx.rules = addRules(emptyRuleSet(), [parseRule(toolName, "allow", "user")!]);
  assert.equal(decidePermission(req, ctx).behavior, "allow");
  assert.equal(decidePermission({ ...req, isDestructive: true }, ctx).behavior, "ask");
  assert.equal(decidePermission(req, { ...ctx, sandboxMode: "read-only" }).behavior, "deny");
  for (const url of ["http://example.com/mcp", "https://user:key@example.com/", "https://example.com/?token=secret"]) {
    assert.throws(() => mcpEndpoint(url));
  }
});
