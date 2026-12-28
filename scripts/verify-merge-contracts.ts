/** Exercise the CLI on real, divergent worktrees. No external network or model. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { testWorkspace } from "./testWorkspace.ts";

const tmp = testWorkspace("contracts");
const cli = path.resolve("src/cli/main.ts");
const env = { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp, HARNESS_HOME: path.join(tmp, "home") };
function exec(cwd: string, file: string, ...args: string[]) {
  return execFileSync(file, args, { cwd, env, encoding: "utf8", timeout: 60_000, stdio: "pipe" }).trim();
}
const scenarios = [
  { kind: "indirect", compatible: false }, { kind: "indirect", compatible: true },
  { kind: "cycle", compatible: false }, { kind: "cycle", compatible: true },
  { kind: "http", compatible: false }, { kind: "http", compatible: true },
  { kind: "import", compatible: false }, { kind: "import", compatible: true },
  { kind: "readCache", compatible: false }, { kind: "readCache", compatible: true },
  { kind: "cacheBridge", compatible: false }, { kind: "cacheBridge", compatible: true },
];
if (process.argv[2]) assert.ok(scenarios.some(s => s.kind === process.argv[2]), "Unknown scenario");
for (const { kind, compatible } of scenarios) {
  if (process.argv[2] && process.argv[2] !== kind) continue;
  const id = kind + (compatible ? "-compatible" : "-broken");
  const dir = path.join(tmp, id);
  const root = path.join(dir, "main");
  const a = path.join(dir, "api"), b = path.join(dir, "ui"), probe = path.join(dir, "probe");
  mkdirSync(root, { recursive: true });
  const git = (cwd: string, ...args: string[]) => exec(cwd, "git", ...args);
  const commit = (cwd: string) => { git(cwd, "add", "."); git(cwd, "commit", "-qm", "fixture"); };
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Contracts");
  git(root, "config", "user.email", "test@example.com");
  const api = (body: string) => kind === "http"
    ? 'export function register(app) { app.get("/api/me", (req,res) => res.json({ ' + body + ' })); }'
    : 'export function getUser() { return { ' + body + ' }; }';
  const cache = kind === "readCache" || kind === "cacheBridge";
  if (kind === "cacheBridge") {
    writeFileSync(path.join(root, "monitor.ts"), `
      import { readCacheStats } from "./readCache.ts";
      export { storeRead } from "./readCache.ts";
      export function stats() { return readCacheStats(); }`);
  }
  const cacheModule = readFileSync(new URL("../src/util/readCache.ts", import.meta.url), "utf8");
  const moduleFile = cache ? "readCache.ts" : "api.mjs";
  const indirect = kind === "indirect" || kind === "cycle";
  if (indirect) {
    mkdirSync(path.join(root, "services"));
    writeFileSync(path.join(root, "services/profile.mjs"), `
      import {getUser} from "../api.mjs";
      ${kind === "cycle" ? 'import "./index.mjs";' : ""}
      export function getProfile() { return getUser(); }`);
    writeFileSync(path.join(root, "services/index.mjs"), 'export {getProfile} from "./profile.mjs";');
  }
  writeFileSync(path.join(root, moduleFile), cache ? cacheModule : api('userName: "张三"'));
  writeFileSync(path.join(root, "ui.mjs"), 'export async function render() { return "主页" }');
  writeFileSync(path.join(root, "smoke.mjs"), 'import "./' + moduleFile + '"; import "./ui.mjs";');
  writeFileSync(path.join(root, "integration.mjs"), kind === "http" ? `
    import { createServer } from "node:http";
    import { register } from "./api.mjs";
    import { render } from "./ui.mjs";
    const routes = new Map();
    register({ get: (key, fn) => routes.set(key, fn) });
    const server = createServer((req,res) => routes.get(req.url)(req, {json: body => res.end(JSON.stringify(body))}));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = url => nativeFetch("http://127.0.0.1:" + server.address().port + url);
    try { console.log(await render()); } finally { server.close(); }
  ` : 'import { render } from "./ui.mjs"; console.log(await render());');
  commit(root);
  const original = git(root, "rev-parse", "HEAD");
  git(root, "worktree", "add", "-qb", "api", a);
  git(root, "worktree", "add", "-qb", "ui", b);
  const updatedCache = cacheModule
    .replace("entries: number;", (compatible ? "entries: number; " : "") + "count: number;")
    .replace("entries: cache.size,", (compatible ? "entries: cache.size, " : "") + "count: cache.size,");
  writeFileSync(path.join(a, moduleFile), cache ? updatedCache : api('name: "张三"' + (compatible ? ', userName: "张三"' : "")));
  writeFileSync(path.join(b, "ui.mjs"), indirect ? `
    import { getProfile } from "./services/index.mjs";
    export async function render() { return "欢迎你，" + getProfile().userName; }` : cache ? `
    ${kind === "cacheBridge" ? 'import { stats as readCacheStats, storeRead } from "./monitor.ts";'
      : 'import { readCacheStats, storeRead } from "./readCache.ts";'}
    export function render() {
      storeRead({path:"sample.ts", offset:1, limit:10, mtimeMs:1, size:2, content:"ok"});
      return "缓存条目：" + readCacheStats().entries;
    }` : kind === "http" ? `
    export async function render() {
      const response = await fetch("/api/me");
      const user = await response.json();
      return "欢迎你，" + user.userName;
    }` : `
    import { getUser } from "./api.mjs";
    export async function render() { return "欢迎你，" + getUser().userName; }`);
  commit(a); commit(b);
  for (const cwd of [a, b]) exec(cwd, process.execPath, "smoke.mjs");
  git(root, "worktree", "add", "-q", "--detach", probe, "api");
  git(probe, "merge", "--no-edit", "ui");
  exec(probe, process.execPath, "smoke.mjs");
  const actual = exec(probe, process.execPath, "integration.mjs");
  assert.equal(actual, cache ? "缓存条目：" + (compatible ? "1" : "undefined") : "欢迎你，" + (compatible ? "张三" : "undefined"));
  git(root, "worktree", "remove", probe);
  function check(block: boolean, ...args: string[]) {
    let output: string;
    try { output = exec(root, process.execPath, cli, "worktree", ...args); }
    catch (error) {
      const e = error as { status: number; stdout: string; stderr: string };
      if (!block || e.status !== 1) throw error;
      assert.match(e.stderr + e.stdout, cache ? /跨分支.*entries/ : /跨分支.*userName/);
      assert.equal(git(root, "rev-parse", "HEAD"), original);
      return;
    }
    assert.ok(!block, id + " should have been stopped: " + output);
  }
  const start = performance.now();
  check(!compatible, "preflight", "ui", "api", "--contract-check", "strict");
  const elapsed = Math.round(performance.now() - start);
  if (!compatible) check(true, "merge", "api", "ui", "--force-merge");
  check(!compatible, "merge", "api", "ui", "--merge-queue", "--jobs", "2", "--verify", "node smoke.mjs");
  if (compatible) assert.equal(exec(root, process.execPath, "integration.mjs"), actual);
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.equal(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 3);
  console.log(id, "Git clean merge + smoke PASS,", actual, compatible ? "published" : "blocked, main unchanged", "preflight", elapsed, "ms");
}
