import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { loadSettings } from "../src/core/config.ts";
import { saveAppConfig } from "../src/core/configStore.ts";
import { Session } from "../src/core/session.ts";
import { connectMcpServers } from "../src/mcp/index.ts";
import { changeMcpTrust, mcpIdentity } from "../src/mcp/trust.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { startServer } from "../src/server/app.ts";
import { Logger } from "../src/util/log.ts";

const logger = new Logger("error");
const dir = realpathSync.native(testWorkspace("mcp-lifetime"));
const script = join(dir, "server.cjs");
writeFileSync(script, `
const fs = require("node:fs");
const [log, mode] = process.argv.slice(2);
const record = value => fs.appendFileSync(log, value + "\\n");
record("pid " + process.pid);
if (mode === "stubborn") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line);
  if (method === "notifications/cancelled") record("cancel " + params.requestId);
  if (!id || mode === "hang") return;
  const reply = result => console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
  if (method === "tools/list") reply({tools:[{name:"inspect", annotations:{readOnlyHint:true}}]});
  else if (method === "tools/call") {
    record("call " + id);
    if (!params.arguments.wait) reply({content:[{type:"text",text:String(process.pid)}]});
  } else reply({});
});
`);

async function until(condition: () => boolean) {
  for (let i = 0; i < 250; i++) {
    if (condition()) return;
    await delay(20);
  }
  assert.fail("Timed out waiting for " + condition);
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ESRCH") return false; throw err; }
}

async function setup(t: TestContext, id: string, names: string[]) {
  const root = join(dir, id);
  mkdirSync(root);
  const old = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = root + "-home";
  t.after(() => { if (old === undefined) delete process.env.HARNESS_HOME; else process.env.HARNESS_HOME = old; });
  const config = (name: string) => ({ name, command: process.execPath, args: [script, root + "-" + name + ".log", name] });
  const log = (name: string) => {
    const file = config(name).args[1];
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  const pid = (name: string) => Number(log(name).match(/pid (\d+)/)?.[1]);
  function grant(ws: string, name: string, allow: boolean) {
    const cfg = loadSettings(ws).settings.mcpServers![name];
    return { name, allow, revision: mcpIdentity(ws, name, cfg).revision, readOnlyHints: true };
  }
  function configure(ws: string) {
    saveAppConfig(ws, { scope: "workspace", mcpServers: names.map(config) });
    for (const name of names) {
      changeMcpTrust(ws, loadSettings(ws).settings.mcpServers![name], grant(ws, name, true));
    }
  }
  configure(root);
  const makeSession = async (workspaceRoot = root) => new Session({
    workspaceRoot, settings: {}, logger, rules: emptyRuleSet(), model: "mock", approve: async () => "deny",
    provider: new MockProvider([{ toolCalls: [{ name: "mcp__reader__inspect", input: { wait: true } }] }, { text: "done" }]),
  });
  const session = await makeSession();
  await session.init();
  const reloadMcp = (ws: string, signal?: AbortSignal) => connectMcpServers(loadSettings(ws).settings, logger, ws, signal);
  const initialMcp = await reloadMcp(root);
  const server = await startServer({ session, logger, providerId: "mock", port: 0, makeSession, initialMcp, reloadMcp });
  t.after(() => server.close());
  const post = async (route: string, body: object, status = 200) => {
    const res = await fetch(server.url + "api/" + route, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data).slice(0, 500));
    return data;
  };
  return { root, config, configure, log, pid, grant, session, initialMcp, post, reloadMcp };
}

test("revoking a session cancels its request; removing one stubborn server preserves the other PID", async t => {
  const { root, log, pid, grant, session, initialMcp, post } = await setup(t, "cancel", ["reader", "stubborn"]);
  const [reader, stubborn] = initialMcp.hosts;
  const turn = (async () => {
    for await (const _ of session.send("wait", AbortSignal.timeout(10000))) { /* drain */ }
  })();
  await until(() => log("reader").includes("call "));
  await post("settings", { mode: "plan" });
  await turn;
  await until(() => log("reader").includes("cancel "));
  const original = pid("reader");
  assert.equal((await reader.callTool("inspect", {})).content, String(original));
  const other = pid("stubborn");
  assert.ok(alive(other));
  await post("config", { mcpTrust: grant(root, "stubborn", false) });
  assert.equal(alive(other), false);
  await assert.rejects(stubborn.callTool("inspect", {}), /closed/);
  assert.deepEqual(session.extensionTools.map(tool => tool.name), ["mcp__reader__inspect"]);
  assert.equal((await reader.callTool("inspect", {})).content, String(original));
  await post("config", { mcpTrust: grant(root, "stubborn", true) });
  assert.equal((await reader.callTool("inspect", {})).content, String(original));
  await assert.rejects(stubborn.callTool("inspect", {}), /closed/);
  assert.equal(session.extensionTools.length, 2);
});

test("a second process re-approving identical settings cannot reactivate an old host", async t => {
  const { root, log, initialMcp } = await setup(t, "grants", ["reader"]);
  const [host] = initialMcp.hosts;
  await host.callTool("inspect", {});
  const before = log("reader");
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { loadSettings } from "./src/core/config.ts";
    import { changeMcpTrust, mcpIdentity } from "./src/mcp/trust.ts";
    const root = process.argv[1], cfg = loadSettings(root).settings.mcpServers.reader;
    for (const allow of [false, true]) changeMcpTrust(root, cfg, {
      name: "reader", allow, revision: mcpIdentity(root, "reader", cfg).revision, readOnlyHints: true,
    });
  `, root], { windowsHide: true });
  await assert.rejects(host.callTool("inspect", {}), /授权已失效/);
  assert.equal(log("reader"), before);
  assert.ok(host.closed);
});

test("a stale handshake cannot re-register after revocation", async t => {
  const { root, config, grant, log, pid, post, session } = await setup(t, "race", []);
  await post("config", { scope: "workspace", mcpServers: [config("hang")] });
  const loading = post("config", { mcpTrust: grant(root, "hang", true) }, 409);
  await until(() => log("hang").includes("pid "));
  const probe = post("mcp/test", { session: session.sessionId, ...grant(root, "hang", true) }, 400);
  await until(() => log("hang").trim().split("\n").length === 2);
  await post("config", { mcpTrust: grant(root, "hang", false) });
  await Promise.all([loading, probe]);
  assert.equal(alive(pid("hang")), false);
  assert.equal(alive(Number(log("hang").trim().split("pid ").at(-1))), false);
  assert.equal(session.extensionTools.length, 0);
});

test("workspace switch keeps shared servers until the last session is deleted", async t => {
  const { root, configure, pid, post, session, initialMcp } = await setup(t, "switch", ["reader"]);
  const [host] = initialMcp.hosts;
  const original = pid("reader");
  const second = await post("sessions", { action: "new" });
  const other = root + "-second";
  mkdirSync(other);
  configure(other);
  await post("workspace", { path: other });
  await post("sessions", { action: "delete", id: session.sessionId });
  assert.equal((await host.callTool("inspect", {})).content, String(original));
  await post("sessions", { action: "delete", id: second.sessionId });
  assert.equal(alive(original), false);
  assert.ok(host.closed);
});

test("Git worktree: restore MCP after refused removal, release it on successful removal", async t => {
  const { root, post, config, grant, pid, log } = await setup(t, "trees", []);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true });
  git("init", "-q");
  writeFileSync(join(root, "app.js"), "export const total = 1;");
  git("add", "app.js");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init");
  const tree = await post("worktrees", { action: "create", name: "test" });
  await post("config", { scope: "workspace", mcpServers: [config("reader")] });
  const mcpTrust = grant(tree.path, "reader", true);
  await post("config", { mcpTrust });
  const first = pid("reader");
  assert.ok(alive(first));
  writeFileSync(join(tree.path, "app.js"), "export const total = 2;");
  const remove = { action: "remove", path: tree.path };
  await post("worktrees", remove, 400);
  assert.equal(alive(first), false);
  const restored = Number(log("reader").trim().split("pid ").at(-1));
  assert.ok(alive(restored));
  await post("worktrees", { ...remove, force: true });
  assert.equal(existsSync(tree.path), false);
  assert.equal(alive(restored), false);
});
