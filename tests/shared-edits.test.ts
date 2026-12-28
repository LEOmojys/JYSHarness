import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Session, type SessionOptions } from "../src/core/session.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { Logger } from "../src/util/log.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import type { DelegationReport } from "../src/core/delegationReport.ts";
import type { ToolResult } from "../src/tools/types.ts";
import { EditTool } from "../src/tools/fsTools.ts";
import { SharedEdits } from "../src/core/sharedEdits.ts";

const done = { text: "done" };
const file = "user.ts";
const read = (file_path = file) => ({ name: "Read", input: { file_path } });
const write = (content: string, file_path = file) => ({ name: "Write", input: { file_path, content } });
const edit = (old_string: string, new_string: string) => ({ name: "Edit", input: { file_path: file, old_string, new_string } });
const agent = (task_id: string, after: string[] = []) => ({ name: "Agent", input: {
  task_id, prompt: task_id, scope: [file, "other.ts"], after,
} });
const batch = (...toolCalls: ReturnType<typeof read | typeof write | typeof edit | typeof agent>[]) => ({ toolCalls });
const login = 'export class User { login() { return "ok"; } }';
const both = 'export class User { login() { return "ok"; } register() { return 201; } }';
const lost = 'export class User { register() { return 201; } }';

async function run(turns: MockTurn[], hooks?: SessionOptions["hooks"]) {
  const root = testWorkspace("shared-edits");
  writeFileSync(join(root, file), "export class User {}");
  const provider = new MockProvider(turns);
  const session = new Session({ workspaceRoot: root, provider, model: provider.model, rules: emptyRuleSet(),
    logger: new Logger("error"), approve: async () => "allow", hooks,
    settings: { permissionMode: "bypassPermissions", sandboxMode: "workspace-write", subagentMaxTurns: 16 } });
  await session.init();
  const results: ToolResult[] = [];
  for await (const ev of session.send("work", AbortSignal.timeout(30000))) {
    if (ev.type === "tool_end") results.push(ev.result);
  }
  return { results, provider, session, text: readFileSync(join(root, file), "utf8") };
}

test("shared writes: repeated version races stop the child and block its dependent", async () => {
  let attempts = 0;
  const { results, text, provider } = await run([batch(agent("login"), agent("web", ["login"])),
    ...Array.from({ length: 3 }, () => [batch(read()), batch(write(login))]).flat(), done, done], {
    PreToolUse: [{ matcher: "^Write$", handler: ({ cwd }) => {
      writeFileSync(join(cwd, file), "// external " + "x".repeat(++attempts));
      return {};
    } }],
  });
  assert.equal(results[0].metadata?.reason, "stalled");
  assert.equal(results[1].metadata?.dependencyBlocked, true);
  assert.equal(text, "// external xxx");
  assert.equal(attempts, 3);
  const report = results[0].metadata?.report as DelegationReport;
  assert.equal(report.progress?.version_conflicts, 3);
  assert.equal(provider.requests.length, 8);
  assert.equal(report.handoff?.attempts, 1);
  assert.match(JSON.stringify(provider.requests[5].messages), /冲突/);
});

test("shared writes: a last-moment external change leaves no temporary file or unknown outcome", async () => {
  const root = testWorkspace("shared-edits");
  const path = join(root, file);
  writeFileSync(path, "initial");
  const conflicts: string[] = [];
  const result = await EditTool.call(edit("initial", "updated").input, {
    cwd: root, workspaceRoot: root, sandbox: { mode: "workspace-write", workspaceRoot: root }, logger: new Logger("error"),
    depth: 1, signal: AbortSignal.timeout(10000), checkApproval: () => {
      writeFileSync(path, "external update");
      return true;
    }, onWriteConflict: (_, kind) => conflicts.push(kind),
  });
  assert.deepEqual(conflicts, ["version"]);
  assert.equal(result.metadata?.outcomeUnknown, false);
  assert.equal(result.isError, true);
  assert.equal(readFileSync(path, "utf8"), "external update");
  assert.deepEqual(readdirSync(root), [file]);
});

test("shared writes: ownership survives a third sibling and expires on version drift", () => {
  for (const code of ["export function login(){ return true }", "const login = () => 1",
    "module.exports = { login() { return true } }", "exports.login = function(){return true}", login]) {
    const turn = new SharedEdits();
    const a = turn.writer(), b = turn.writer(), c = turn.writer();
    const initial = "function old(){return false}";
    a.commit(file, "v0", "v1", initial, initial + "\n" + code);
    const combined = code + "\nfunction register(){return 201}";
    assert.equal(b.check(file, "v1", combined), undefined, "pre-existing helper can be removed");
    b.commit(file, "v1", "v2", initial + "\n" + code, combined);
    assert.ok(b.check(file, "v2", "function register(){return 201}"));
    assert.ok(a.check(file, "v2", code));
    assert.ok(c.check(file, "v2", code));
    assert.equal(c.check(file, "v2", combined + "\n// formatting"), undefined);
    assert.equal(c.check(file, "external", ""), undefined);
  }
});

test("shared writes: fresh reads cannot justify erasing another worker's new method", async () => {
  for (const proposal of [write(lost), edit(login, lost), write(lost + " // login() {}"), write('export class User { login() {} }')]) {
    const { results, text } = await run([batch(agent("login"), agent("register"), agent("web", ["register"])),
      batch(read()), batch(write(login)), done, batch(read()), batch(proposal), done, done, done]);
    assert.equal(text, login);
    assert.equal(results[1].isError, true);
    assert.equal((results[1].metadata?.report as DelegationReport).progress?.protected_writes, 1);
    assert.equal(results[2].metadata?.dependencyBlocked, true);
  }
});

test("shared writes: conflicts count once per round and reset only on commit to that path", async () => {
  let attempts = 0;
  const { results, text } = await run([batch(agent("login")), batch(read()),
    batch(write(login), write(login), write(login)), batch(read()), batch(write(login)),
    batch(read()), batch(write(login)), batch(read()), batch(write(login)), batch(read()), batch(write(login)),
    done, done], { PreToolUse: [{ matcher: "^Write$", handler: ({ cwd }) => {
      if (![5, 7].includes(++attempts)) writeFileSync(join(cwd, file), "// race" + "x".repeat(attempts));
      return {};
    } }] });
  assert.equal(attempts, 7);
  assert.equal(text, login);
  assert.ok(!results[0].isError);
  assert.equal((results[0].metadata?.report as DelegationReport).progress?.version_conflicts, 5);
});

test("shared writes: unrelated success does not resolve an outstanding conflict", async () => {
  const { results } = await run([batch(agent("login")), batch(read()), batch(write(login)), batch(write("ok", "other.ts")), done, done],
    { PreToolUse: [{ matcher: "^Write$", handler: ({ cwd, toolInput }) => {
      if (toolInput?.file_path === file) writeFileSync(join(cwd, file), "// race");
      return {};
    } }] });
  assert.equal(results[0].metadata?.reason, "blocked");
});

test("shared writes: writer can revise its own methods and later turns can intentionally remove them", async () => {
  const { session, text, results } = await run([batch(agent("login")), batch(read()), batch(write(login)), batch(write(lost)), done, done,
    batch(agent("rename")), batch(read()), batch(write(login)), done, done]);
  assert.equal(text, lost);
  assert.ok(!results[0].isError);
  for await (const ev of session.send("rename", AbortSignal.timeout(10000))) {
    if (ev.type === "tool_end") assert.ok(!ev.result.isError);
  }
  assert.equal(readFileSync(join(session.workspaceRoot, file), "utf8"), login);
});

test("shared writes: a corrected proposal unblocks downstream and keeps both features", async () => {
  const { results, text, provider } = await run([batch(agent("login"), agent("register"), agent("web", ["register"])),
    batch(read()), batch(write(login)), done, batch(read()), batch(write(lost)), batch(read()), batch(write(both)), done, done, done]);
  assert.equal(text, both);
  assert.match(JSON.stringify(provider.requests[6].messages), /another agent/i);
  assert.ok(results.every(r => !r.isError));
});
