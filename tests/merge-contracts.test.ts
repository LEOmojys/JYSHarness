import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compareContracts, contractCheck } from "../src/core/mergeContracts.ts";
import { mergeBranchesAsync } from "../src/core/worktreeMerge.ts";
import { runWorktree } from "../src/cli/worktree.ts";

const old = 'export function getUser(){return { userName: "Li" }}';
const renamed = old.replace("userName", "name");
const client = 'import { getUser } from "./api.js"; export const label = getUser().userName;';
function check(before: string, after: string, use: string, ext = "js") {
  const producer = "api." + ext, consumer = "ui." + ext;
  const a = new Map([[producer, after]]);
  const b = new Map([[producer, before], [consumer, use]]);
  const merged = new Map([...b, ...a]);
  const report = compareContracts(a, b, merged);
  assert.deepEqual(report, compareContracts(b, a, merged));
  return report;
}

test("contracts: JS object fields, destructuring and aliases are tied to actual declarations", () => {
  for (const use of [client, 'import {getUser as get} from "./api.js"; const {userName: label} = get();',
    'const { getUser } = require("./api.js"); console.log(getUser()["userName"]);']) {
    const cjs = use.includes("require");
    const source = cjs ? old.replace("export function getUser", "exports.getUser = function") : old;
    assert.match(check(source, source.replace("userName", "name"), use).errors.join(), /userName/);
  }
  assert.deepEqual(check(old, old.replace("Li", "Li Wei"), client).errors, []);
  assert.deepEqual(check(old, renamed, client.replace("userName", "preexisting")).errors, []);
  assert.deepEqual(check(old, renamed, client.replace("getUser().", '({userName:"ok"}).')).errors, []);
  assert.deepEqual(check(old, renamed, client.replace("userName;", 'userName ?? getUser().name;')).errors, []);
});

test("contracts: TS detects incompatible exports, deletion and required arguments", () => {
  assert.match(check(old, renamed, client, "ts").errors.join(), /userName/);
  assert.match(check(old, renamed.replace("getUser", "fetchUser"), client, "ts").errors.join(), /TS2305/);
  assert.match(check(old, old.replace("()", "(id: number)"), client, "ts").errors.join(), /TS2554/);
  assert.match(check(old.replace("()", "(id: string)"), old.replace("()", "(id: number)"),
    client.replace("getUser()", 'getUser("A")'), "ts").errors.join(), /TS2345/);
  assert.deepEqual(check(old, old.replace("()", "(id?: number)"), client, "ts").errors, []);
  const consumer = new Map([["ui.ts", client]]);
  const orig = new Map([...consumer, ["api.ts", old] as const]);
  assert.match(compareContracts(orig, new Map(), consumer).errors.join(), /TS2307/);
});

const route = 'app.get("/api/me", (req,res) => res.json({ userName: "Li" }));';
const next = route.replace("userName", "name");
const read = 'async function render(){const u = await (await fetch("/api/me")).json(); return u.userName;}';
test("contracts: matching literal GET, local shadowing, fallback, unrelated routes and ambiguous responses", () => {
  assert.match(check(route, next, read).errors.join(), /userName.*GET \/api\/me/);
  assert.match(check(route, next, read.replace("return u.userName", "const {userName} = u; return userName")).errors.join(), /userName/);
  for (const use of [read.replace("/api/me","/api/other"), read.replace("render()", "render(fetch)"),
    read.replace("return u.userName", 'return ((u) => u.userName)({userName: "ok"})'),
    read.replace("return u.userName", 'return "u.userName"')]) {
    assert.deepEqual(check(route, next, use).errors, []);
  }
  assert.deepEqual(check(route, next + route, read).errors, []);
  assert.deepEqual(check(route, next.replace("name:", "...data, name:"), read).errors, []);
  assert.deepEqual(check(route, next.replace("res.json", "req.ok ? res.json({userName:1}) : res.json"), read).errors, []);
  const fallback = check(route, next, read.replace("u.userName", "u.userName ?? u.name"));
  assert.equal(fallback.errors.length, 0);
  assert.equal(fallback.warnings.length, 1);
});

test("contracts: coincidental getter/parameter names only advise, never block by default", () => {
  const result = check(old, renamed, "function showUser(user){ return user.userName; }");
  assert.deepEqual(result.errors, []);
  assert.match(result.warnings.join(), /同名对象/);
});

test("contracts: CLI strict gates uncertain reads, auto warns and warn never overrides other checks", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "jys-contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  function commit(file: string, text: string) {
    writeFileSync(path.join(root, file), text);
    git("add", file);
    git("commit", "-qm", "change");
  }
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  commit("api.js", old);
  git("checkout", "-qb", "ui");
  commit("ui.js", "function showUser(user){ return user.userName; }");
  git("checkout", "-q", "main");
  commit("api.js", renamed);
  const original = git("rev-parse", "HEAD");
  assert.equal(await runWorktree(["preflight", "ui"], root), 0);
  assert.equal(await runWorktree(["merge", "ui", "--contract-check", "strict"], root), 1);
  assert.equal(await runWorktree(["preflight", "ui", "--contract-check", "invalid"], root), 2);
  git("checkout", "-q", "ui");
  commit("ui.js", client);
  git("checkout", "-q", "main");
  assert.equal(await runWorktree(["preflight", "ui"], root), 1);
  assert.equal(await runWorktree(["preflight", "ui", "--contract-check", "warn"], root), 0);
  assert.equal(git("rev-parse", "HEAD"), original);
  assert.equal(git("status", "--porcelain"), "");
  git("checkout", "-q", "ui");
  commit("ui.js", "export function invalid(");
  git("checkout", "-q", "main");
  assert.equal(await runWorktree(["preflight", "ui"], root), 0);
  assert.equal(await runWorktree(["preflight", "ui", "--contract-check", "strict"], root), 1);
});

test("contracts: inspect the staged resolution before commit, abort without publishing stale reads", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "jys-contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const write = (file: string, text: string) => writeFileSync(path.join(root, file), text);
  const save = () => { git("add", "."); git("commit", "-qm", "change"); };
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  write("api.js", old);
  write("title.txt", "original");
  save();
  git("checkout", "-qb", "ui");
  write("ui.js", client);
  write("title.txt", "incoming");
  save();
  git("checkout", "-q", "main");
  write("api.js", renamed);
  write("title.txt", "current");
  save();
  const original = git("rev-parse", "HEAD");
  const result = await mergeBranchesAsync(root, {
    branches: ["ui"], inspect: contractCheck(root, "auto"),
    async resolve() {
      write("title.txt", "resolved");
      git("add", "title.txt");
      return { ok: true, reviewedTree: git("write-tree") };
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /跨分支.*userName/);
  assert.equal(git("rev-parse", "HEAD"), original);
  assert.equal(git("status", "--porcelain"), "");
});

test("contracts: follow unchanged imports in Git, bound cycles, depth and fan-out, retain direct evidence", t => {
  const root = mkdtempSync(path.join(tmpdir(), "jys-imports-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (input: string, ...args: string[]) => execFileSync("git", args, { cwd: root, input, encoding: "utf8" }).trim();
  git("", "init", "-q");
  const blob = (src: string) => git(src, "hash-object", "-w", "--stdin");
  const tree = (entries: Record<string, string>) => git(Object.entries(entries)
    .map(([name, id]) => "100644 blob " + id + "\t" + name + "\n").join(""), "mktree");
  const before = blob(old), after = blob(renamed);
  const bridge = blob('export {getUser} from "./api.js"; import "./view";');
  const view = blob('export * from "./bridge";');
  const via = client.replace("./api.js", "./view");
  function check(shared: Record<string, string>, code: string, mode: "auto" | "strict" = "strict") {
    const ui = blob(code);
    const a = tree({ ...shared, "api.ts": after });
    const b = tree({ ...shared, "api.ts": before, "ui.ts": ui });
    const merged = tree({ ...shared, "api.ts": after, "ui.ts": ui });
    return () => contractCheck(root, mode)(a, b, merged);
  }
  // The checkout deliberately disagrees with the committed snapshot.
  writeFileSync(path.join(root, "bridge.ts"), old);
  const middle = { "bridge.ts": bridge, "view.ts": view };
  assert.throws(check(middle, via), /ui.ts.*userName/);
  assert.doesNotThrow(check({ ...middle, "bridge.ts": blob(old) }, via));
  assert.throws(check({ ...middle, "large.ts": blob(" ".repeat(262145)) }, 'import "./large";' + via, "auto"), /userName/);
  assert.throws(check({ ...middle, "bad.ts": blob("function (") }, 'import "./bad";' + via, "auto"), /userName/);
  const deep = { ...middle, "layer.ts": blob('export * from "./view";'), "top.ts": blob('export * from "./layer";') };
  assert.throws(check(deep, client.replace("./api.js", "./top")), /超过 3 层/);
  const extra = blob("export {};");
  const many = Array.from({ length: 81 }, (_, i) => "item" + i);
  assert.throws(check(Object.fromEntries(many.map(name => [name + ".ts", extra])),
    many.map(name => 'import "./' + name + '";').join("")), /超过限制/);
  // A popular export must not trigger a reverse scan of every unchanged caller.
  const caller = blob(client);
  const consumers = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ["caller" + i + ".ts", caller]));
  for (const [count, shared] of [[0, middle], [5000, { ...middle, ...consumers }]] as const) {
    const inspect = check(shared, via);
    const start = performance.now();
    assert.throws(inspect, /ui.ts.*userName/);
    t.diagnostic(count + " unchanged callers, contract check " + Math.round(performance.now() - start) + " ms");
  }
});
