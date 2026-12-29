import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { copyTree } from "../src/plugins/manager.ts";
import { test, type TestContext } from "node:test";
import { join, resolve } from "node:path";
import { existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { Session } from "../src/core/session.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { startServer } from "../src/server/app.ts";
import { Logger } from "../src/util/log.ts";
import { UnconfiguredProvider } from "../src/providers/unconfigured.ts";
import { connectMcpServers, type McpRuntime } from "../src/mcp/index.ts";
import { saveAppConfig } from "../src/core/configStore.ts";
import { loadSettings } from "../src/core/config.ts";

const temp = realpathSync.native(testWorkspace("extension-ui"));
async function setup(t: TestContext, key: string, noModel = false) {
  const root = join(temp, key);
  mkdirSync(root);
  const old = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = root + "-home";
  t.after(() => {
    if (old === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = old;
  });
  const logger = new Logger("error");
  const provider = noModel ? new UnconfiguredProvider("No API key") : new MockProvider([]);
  const makeSession = async (workspaceRoot = root) => new Session({ workspaceRoot, provider, settings: {}, model: "mock",
    logger, rules: emptyRuleSet(), approve: async () => "deny" });
  const session = await makeSession();
  await session.init();
  const connected = new Map<string, McpRuntime>();
  const reloadMcp = async (ws: string) => {
    for (const host of connected.get(ws)?.hosts ?? []) host.close();
    const mcp = await connectMcpServers(loadSettings(ws).settings, logger, ws);
    connected.set(ws, mcp);
    return mcp;
  };
  t.after(() => { for (const mcp of connected.values()) for (const host of mcp.hosts) host.close(); });
  const server = await startServer({ session, logger, port: 0, providerId: provider.id, makeSession, reloadMcp });
  t.after(() => server.close());
  async function post(route: string, body: object, expected = 200) {
    const response = await fetch(server.url + "api/" + route, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: session.sessionId, ...body }),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  return { root, session, post, url: server.url, connected };
}

test("manage project Markdown without stale overwrites, self-approval or permanent removal", async t => {
  const { root, session, post } = await setup(t, "project");
  const content = readFileSync("examples/demo-workspace/.harness/skills/release-notes/SKILL.md", "utf8");
  const create = { action: "create", content };
  await post("skills", { ...create, content: content.replace("release-notes", "../other") }, 409);
  await post("skills", create);
  await post("skills", create, 409);
  assert.equal(session.projectSkills[0].status, "pending");
  const revisions = [session.projectSkills[0].revision];
  await post("skills", { action: "trust", revisions });
  assert.equal(session.skills.length, 1);
  assert.equal((await post("skills", { action: "editor", revisions })).content, content);
  const edit = { action: "edit", revisions, content: content + "\nNew instructions" };
  await post("skills", edit);
  assert.equal(session.projectSkills[0].status, "changed");
  assert.equal(session.skills.length, 0);
  await post("skills", edit, 409);
  await post("skills", { action: "remove", revisions }, 409);
  const removed = await post("skills", { action: "remove", revisions: [session.projectSkills[0].revision] });
  assert.equal(readFileSync(join(root, removed.backup), "utf8"), edit.content);
  assert.equal(session.projectSkills.length, 0);
  await post("skills", create);
  assert.equal(session.projectSkills[0].status, "pending");
});

test("project skill creation refuses a linked parent", async t => {
  const { root, post } = await setup(t, "linked");
  const other = join(temp, "foreign");
  mkdirSync(other);
  mkdirSync(join(root, ".harness"), { recursive: true });
  symlinkSync(other, join(root, ".harness/skills"), process.platform === "win32" ? "junction" : "dir");
  await post("skills", { action: "create", content: "---\nname: example\n---\nHello" }, 409);
  assert.equal(existsSync(join(other, "example.md")), false);
});

test("install the npm-scripts example disabled, enable and invoke it, then safely uninstall", async t => {
  const { root, post, url, session } = await setup(t, "plugin");
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", scripts: { build: "node build.js" } }));
  const source = resolve("examples/plugins/npm-scripts");
  const install = { action: "install", source };
  await post("plugins", { ...install, session: "stale" }, 404);
  await post("plugins", { ...install, source: "--force" }, 400);
  await post("plugins", install);
  const list = await (await fetch(url + "api/plugins?session=" + session.sessionId)).json();
  const dir = list.plugins[0].dir;
  assert.equal(JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8")).enabled, false);
  await post("plugins", install, 400);
  await post("command", { command: "scripts" }, 400);
  await post("plugins", { action: "setEnabled", enabled: true, dir });
  const enabled = await (await fetch(url + "api/plugins?session=" + session.sessionId)).json();
  assert.deepEqual(enabled.plugins[0].commands, ["/scripts"]);
  assert.match((await post("command", { command: "scripts" })).output, /node build\.js/);
  await post("plugins", { action: "uninstall", dir: source, name: "npm-scripts" }, 400);
  const result = await post("plugins", { action: "uninstall", dir, name: "npm-scripts" });
  assert.ok(existsSync(join(result.backup, "index.ts")));
  assert.equal(existsSync(dir), false);
  await post("command", { command: "scripts" }, 400);
});

test("GitHub installation uses Git to clone a local mirror and never runs the new plugin", async t => {
  const { root, post } = await setup(t, "mirror");
  const repo = join(temp, "source");
  copyTree(resolve("examples/plugins/npm-scripts"), repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c",
    "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, windowsHide: true });
  git("init", "-q");
  git("add", "-f", ".");
  git("commit", "-qm", "test");
  const source = "https://github.com/harness-test/npm-scripts";
  const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url." + pathToFileURL(repo).href + ".insteadOf",
    GIT_CONFIG_VALUE_0: source + ".git", GIT_ALLOW_PROTOCOL: "file" };
  for (const [key, value] of Object.entries(env)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
  }
  await post("plugins", { action: "install", source });
  const dir = join(root, ".harness/plugins/npm-scripts");
  assert.equal(JSON.parse(readFileSync(join(dir, "plugin.lock.json"), "utf8")).source, source + ".git");
  assert.equal(JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8")).enabled, false);
  assert.equal(existsSync(join(dir, ".git")), false);
});

test("MCP connection check performs a real stdio handshake only for the approved version", async t => {
  const { root, session, post } = await setup(t, "mcp", true);
  const name = "echo";
  const server = { name, command: process.execPath, args: [resolve("tests/fixtures/mcp-echo.mjs")] };
  await post("config", { scope: "workspace", mcpServers: [server, server] }, 400);
  const saved = await post("config", { scope: "workspace", mcpServers: [server] });
  assert.equal(saved.config.mcpScope, "workspace");
  assert.deepEqual(saved.mcpErrors, []);
  assert.equal(saved.config.mcpServers[0].trusted, false);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(root, ".jysharness/settings.json"), "utf8"))), ["mcpServers"]);
  const { revision } = saved.config.mcpServers[0];
  await post("mcp/test", { name, revision }, 400);
  await post("config", { mcpTrust: { name, revision, allow: true } });
  assert.ok(session.extensionTools.length >= 2);
  await post("mcp/test", { name, revision: "old" }, 409);
  assert.ok((await post("mcp/test", { name, revision })).count >= 2);
  await post("config", { mcpTrust: { name, revision, allow: false } });
  assert.equal(session.extensionTools.length, 0);
  await post("mcp/test", { name, revision }, 400);
});

test("user MCP changes reload only workspaces inheriting the user list", async t => {
  const { root, post, connected } = await setup(t, "shared");
  const other = join(temp, "inherits");
  const independent = join(temp, "independent");
  mkdirSync(other);
  mkdirSync(independent);
  saveAppConfig(independent, { scope: "workspace", mcpServers: [] });
  await post("workspace", { path: other });
  await post("workspace", { path: independent });
  const saved = await post("config", { scope: "user", mcpServers: [{ name: "pending", command: "node" }] });
  assert.equal(saved.config.mcpScope, "user");
  assert.deepEqual(saved.mcpErrors, []);
  assert.deepEqual([...connected.keys()].sort(), [root, other].sort());
  assert.equal(connected.get(other)?.clients.length, 0);
  assert.deepEqual(loadSettings(independent).settings.mcpServers, {});
});
