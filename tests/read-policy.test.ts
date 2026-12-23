import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Session } from "../src/core/session.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { OpenAIProvider } from "../src/providers/openai.ts";
import { emptyRuleSet, parseRule } from "../src/permissions/rules.ts";
import { guardPath } from "../src/sandbox/paths.ts";
import { redactSecrets } from "../src/util/redact.ts";
import { Logger } from "../src/util/log.ts";
import { BashTool } from "../src/tools/shell.ts";
import { startServer } from "../src/server/app.ts";
import { execFileSync } from "node:child_process";

const logger = new Logger("error");
const fake = "synthetic-value-QA-721";
const read = (file_path: string) => ({ name: "Read", input: { file_path } });
const grep = (dir: string) => ({ name: "Grep", input: { path: dir, pattern: "MARKER", max_results: 6 } });
const done = { text: "done" };
async function workspace(t: TestContext) {
  const base = await mkdtemp(path.join(os.tmpdir(), "jys-read-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, "repo");
  await mkdir(path.join(root, ".jysharness"), { recursive: true });
  await writeFile(path.join(root, ".env.local"), "DB_PASSWORD=" + fake + "\nPORT=4317\nMARKER=restricted");
  await writeFile(path.join(root, ".jysharness/secrets.json"), JSON.stringify({ test: "MARKER-credential" }));
  await writeFile(path.join(root, "src.ts"), "export const MARKER = 'ordinary';\n");
  await writeFile(path.join(root, "private.txt"), "MARKER-forbidden");
  await writeFile(path.join(base, "outside.txt"), "MARKER-outside");
  return root;
}

async function drain(session: Session) {
  await session.init();
  const results = [];
  for await (const event of session.send("inspect", new AbortController().signal)) {
    if (event.type === "tool_end") results.push({ ...event.result, name: event.name });
  }
  await session.flushPersist();
  return results;
}

test("file policy: requested and real paths, private keys, public keys and custom credentials home", async t => {
  const root = await workspace(t);
  const home = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = path.join(root, "custom");
  t.after(() => {
    if (home === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = home;
  });
  await symlink(path.join(root, ".jysharness"), path.join(root, "alias"), "junction");
  for (const mode of ["workspace-write", "read-only", "danger-full-access"] as const) {
    const decision = (name: string) => guardPath(path.join(root, name), {
      access: "read", policy: { mode, workspaceRoot: root },
    }).decision;
    for (const p of ["src.ts", "node_modules/lib/index.js", ".ssh/id_rsa.pub"]) assert.equal(decision(p), null);
    for (const p of [".env", ".ENV.local", "cert.pem", ".npmrc", "../outside.txt"]) assert.equal(decision(p)?.behavior, "ask");
    for (const p of ["id_rsa", ".ssh/id_ed25519", ".aws/credentials", "app.key", "custom/secrets.json",
      "alias/secrets.json", ".jysharness/secrets.json.corrupt-1"]) assert.equal(decision(p)?.behavior, "deny", p);
  }
});

test("directory search skips restricted files; direct searches respect Read rules and forced prompts", async t => {
  const root = await workspace(t);
  const rules = emptyRuleSet();
  rules.deny.push(parseRule("Read(private.txt)", "deny")!);
  rules.allow.push(parseRule("*", "allow")!);
  const turns: MockTurn[] = [{ toolCalls: [grep("."), grep("private.txt"), read(".jysharness/secrets.json"),
    { name: "Glob", input: { pattern: "**/*" } }, read(".env.local")] },
    { toolCalls: [grep(".env.local"), read("../outside.txt")] }, done];
  const requests: string[] = [];
  const session = new Session({ workspaceRoot: root, settings: { permissionMode: "bypassPermissions" },
    rules, provider: new MockProvider(turns), model: "mock", logger, approve: async r => {
      requests.push(r.decision.reason);
      assert.equal(r.decision.canRemember, false);
      return "deny";
    } });
  const results = await drain(session);
  assert.deepEqual(requests, ["sensitive_read", "sensitive_read", "external_read"]);
  assert.equal(results.filter(r => r.isError).length, 5);
  assert.match(JSON.stringify(results), /ordinary/);
  assert.doesNotMatch(JSON.stringify(results), /MARKER-(forbidden|credential|outside)|MARKER=restricted|private\.txt/);
});

test("redaction preserves useful fields, source references, line offsets and repeated masking", () => {
  const input = [
    "export API_KEY=" + fake, "DB_PASSWORD=first " + fake, "Authorization: Bearer " + fake,
    "cookie: id=" + fake, "url=https://admin:" + fake + "@localhost/test", "error: secret=" + fake,
    "https://localhost?access_token=" + fake + "&limit=1", "const clientSecret = '" + fake + "';",
    JSON.stringify({ apiKey: fake, refresh_token: fake, port: 3000 }),
    "-----BEGIN OPENSSH PRIVATE KEY-----", fake, "-----END OPENSSH PRIVATE KEY-----",
    "const apiKey = process.env.OPENAI_API_KEY;", "const tokenCount = 42;", "PORT=3000",
  ].join("\n");
  const safe = redactSecrets(input);
  assert.ok(!safe.includes(fake));
  assert.equal(safe.split("\n").length, input.split("\n").length);
  assert.match(safe, /process.env.OPENAI_API_KEY/);
  assert.match(safe, /tokenCount = 42/);
  assert.match(safe, /"port":3000/);
  assert.match(safe, /&limit=1/);
  assert.equal(redactSecrets(safe), safe);
  for (const ordinary of ["Basic usage for developers", "tokenCount=120", "apiKey: string;", "const secret = process.env.SECRET;",
    "MAX_TOKENS=1024", "publicKey: 'example'", "const passwordHash = 'digest';", "PORT=3000",
    "const apiKey = keyInfo.key;", "this.apiKey = opts.apiKey;", "function count(token: string): number {",
    "const token = trimmed.split(/ /)[0];", "authorization: \x60Bearer ${this.apiKey}\x60,"]) {
    assert.equal(redactSecrets(ordinary), ordinary);
  }
});

test("model-facing Bash description omits the local executable path", () => {
  assert.doesNotMatch(BashTool.description, /[a-z]:[\\/]|\/(?:home|Users|usr|bin)\//i);
  assert.match(BashTool.description, /PowerShell/);
});

test("Read, Grep and saved history mask synthetic secrets in concatenated source literals", async t => {
  const root = await workspace(t);
  const lines = [
    'console.log("API_KEY="+"' + fake + '");',
    "log('db_password: ' + 'synthetic-' + \"value-QA-721\");",
    'log("PORT=" + "4317");',
  ];
  const body = lines.join("\n");
  const safe = redactSecrets(body);
  assert.equal(redactSecrets(safe), safe);
  assert.doesNotMatch(safe, /synthetic-|value-QA-721/);
  assert.match(safe, /API_KEY=\[REDACTED\]/);
  assert.ok(safe.includes(lines[2]));
  await writeFile(path.join(root, "log.mjs"), body);
  const provider = new MockProvider([{toolCalls: [read("log.mjs"), {
    name: "Grep", input: {path:"log.mjs", pattern:"API_KEY|db_password"},
  }]}, done]);
  const session = new Session({workspaceRoot:root, settings:{permissionMode:"plan"},
    rules:emptyRuleSet(), provider, model:"mock", logger, approve:async()=>"deny"});
  const results = await drain(session);
  assert.equal(results.length, 2);
  for (const result of results) assert.match(result.content, /API_KEY=\[REDACTED\]/);
  const disk = await readFile(path.join(root, ".harness/sessions", session.sessionId + ".jsonl"), "utf8");
  assert.doesNotMatch(JSON.stringify([provider.requests,results,disk]), /synthetic-|value-QA-721/);
  assert.equal(await readFile(path.join(root, "log.mjs"), "utf8"), body);
});

test("paged reads and recursive Grep mask entire multi-line values before selecting lines", async t => {
  const root = await workspace(t);
  await writeFile(path.join(root, "notes.txt"), [
    "-----BEGIN PRIVATE KEY-----", fake, "-----END PRIVATE KEY-----",
    'API_KEY="first', fake, 'last"', "MARKER=visible",
  ].join("\n"));
  const provider = new MockProvider([{ toolCalls: [
    { name: "Read", input: { file_path: "notes.txt", offset: 2, limit: 4 } }, grep("notes.txt"),
  ] }, done]);
  const session = new Session({ workspaceRoot: root, settings: { permissionMode: "plan" },
    rules: emptyRuleSet(), provider, model: "mock", logger, approve: async () => "deny" });
  const results = await drain(session);
  assert.equal(results.length, 2);
  assert.match(results.find(r => r.name === "Read")!.content, /lines=2-5/);
  assert.match(results.find(r => r.name === "Grep")!.content, /7\tMARKER=visible/);
  const ordered = provider.requests[1]!.messages.flatMap(m => m.content).filter(b => b.type === "tool_result");
  assert.deepEqual(ordered.map(b => b.content), ["Read", "Grep"].map(name => results.find(r => r.name === name)!.content));
  assert.ok(!JSON.stringify(results).includes(fake));
  assert.ok(!JSON.stringify(provider.requests).includes(fake));
});

test("no-prompt mode denies sensitive reads without losing ordinary sources", async t => {
  const root = await workspace(t);
  const session = new Session({ workspaceRoot: root, settings: { approvalPolicy: "never", permissionMode: "bypassPermissions" },
    rules: emptyRuleSet(), provider: new MockProvider([{ toolCalls: [read(".env.local"), read("../outside.txt"), read("src.ts")] }, done]),
    model: "mock", logger, approve: async () => assert.fail("must not prompt") });
  const results = await drain(session);
  assert.equal(results.filter(r => r.isError).length, 2);
  assert.match(results.find(r => !r.isError)!.content, /ordinary/);
  assert.deepEqual(session.approvals.history.map(r => r.reason), ["mode_dont_ask", "mode_dont_ask", "read_only_default"]);
});

test("background and foreground command buffers do not expose the tail of a long secret", async t => {
  const root = await workspace(t);
  await writeFile(path.join(root, "big.cjs"),
    "process.stdout.write('API_KEY=' + 'a'.repeat(550000) + '" + fake + "\\nDONE-LOG\\n');");
  const provider = new MockProvider([
    { toolCalls: [{ name: "Bash", input: { command: "node big.cjs" } }] },
    { toolCalls: [{ name: "Bash", input: { command: "node big.cjs", run_in_background: true } }] },
    { toolCalls: [{ name: "JobOutput", input: { job_id: "job_1", wait_ms: 15000 } }] }, done,
  ]);
  const session = new Session({ workspaceRoot: root, settings: { permissionMode: "bypassPermissions" },
    rules: emptyRuleSet(), provider, model: "mock", logger, approve: async () => "deny" });
  t.after(() => session.jobs.killAll());
  const results = await drain(session);
  assert.match(results[0]!.content, /DONE-LOG/);
  assert.match(results[2]!.content, /DONE-LOG/);
  assert.ok(!JSON.stringify(provider.requests).includes(fake));
  assert.ok(!JSON.stringify(results).includes(fake));
});

test("real Git workspace: approved reads, terminal, Hook and plugin output stay masked on the wire and on disk", async t => {
  const root = await workspace(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  git("init", "-q");
  await writeFile(path.join(root, "report.cjs"), "console.log('test-ok'); console.error('API_KEY=" + fake + "');");
  git("add", "src.ts", "report.cjs");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  const calls = [read(".env.local"), read("src.ts"), { name: "Bash", input: { command: "node report.cjs" } },
    { name: "DemoReport", input: {} }, read(".env.local")];
  const bodies: string[] = [];
  const endpoint = createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) body += part;
    const call = calls[bodies.length];
    bodies.push(body);
    const delta = call ? { tool_calls: [{ index: 0, id: "t" + bodies.length, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.input) } }] } : { content: "done" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [{ delta, finish_reason: call ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
  });
  await new Promise<void>(resolve => endpoint.listen(0, "127.0.0.1", resolve));
  t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
  const baseUrl = "http://127.0.0.1:" + (endpoint.address() as AddressInfo).port;
  const approvals: string[] = [];
  const observed: string[] = [];
  const session = new Session({ workspaceRoot: root, settings: { permissionMode: "bypassPermissions", maxTurns: 8 },
    rules: emptyRuleSet(), provider: new OpenAIProvider({ baseUrl, apiKey: "local-only" }), model: "local", logger,
    hooks: { PostToolUse: [{ handler: payload => {
      observed.push(String(payload.toolResult));
      return { additionalContext: "CLIENT_SECRET=" + fake };
    } }] },
    approve: async r => { approvals.push(r.decision.reason); return "always"; },
  });
  session.setExtensionTools([{ name: "DemoReport", inputSchema: { type: "object" }, description: "diagnostics",
    isReadOnly: true, isConcurrencySafe: () => true, call: async () => ({ content: "Authorization: Bearer " + fake }) }]);
  const results = await drain(session);
  assert.equal(bodies.length, 6);
  assert.deepEqual(approvals, ["sensitive_read", "sensitive_read"]);
  assert.equal(session.approvals.size, 0);
  assert.equal(results[2]?.metadata?.exitCode, 0);
  assert.equal(results.at(-1)?.metadata?.cached, true);
  const last = JSON.parse(bodies.at(-1)!).messages.filter((m: { role: string }) => m.role === "tool");
  assert.equal(last.length, 5);
  assert.match(last[0].content, /DB_PASSWORD=\[REDACTED\]/);
  assert.match(last[0].content, /PORT=4317/);
  assert.match(last[1].content, /ordinary/);
  assert.match(last[2].content, /test-ok/);
  assert.match(last[3].content, /Bearer \[REDACTED\]/);
  assert.match(last[3].content, /CLIENT_SECRET=\[REDACTED\]/);
  const disk = await readFile(path.join(root, ".harness/sessions", session.sessionId + ".jsonl"), "utf8");
  for (const surface of [...bodies, ...observed, disk, JSON.stringify(results), JSON.stringify(session.messages)]) {
    assert.ok(!surface.includes(fake), "fixture credential reached an output surface");
  }
  assert.equal(git("diff", "--name-only"), "");
  assert.ok((await readFile(path.join(root, ".env.local"), "utf8")).includes(fake));
});

test("Web file preview and session restore mask values, never writing placeholders over secrets", async t => {
  const root = await workspace(t);
  const provider = new MockProvider([{ toolCalls: [read(".env.local")] },
    { toolCalls: [{ name: "Write", input: { file_path: ".env.local", content: "DB_PASSWORD=[REDACTED]" } }] }, done]);
  const session = new Session({ workspaceRoot: root, settings: { permissionMode: "bypassPermissions" },
    rules: emptyRuleSet(), provider, model: "mock", logger, approve: async () => "allow",
    resumeMessages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "old", content: "API_KEY=" + fake }] }] });
  const results = await drain(session);
  assert.equal(results[1]?.isError, true);
  assert.match(results[1]!.content, /masked values/);
  assert.ok(!JSON.stringify(provider.requests).includes(fake));
  assert.ok((await readFile(path.join(root, ".env.local"), "utf8")).includes(fake));
  const server = await startServer({ session, logger, port: 0, providerId: "mock" });
  t.after(server.close);
  const preview = (file: string) => fetch(server.url + "api/file?path=" + encodeURIComponent(file));
  assert.equal((await preview(".jysharness/secrets.json")).status, 403);
  const data = await (await preview(".env.local")).json();
  assert.match(data.content, /PORT=4317/);
  assert.ok(!data.content.includes(fake));
});
