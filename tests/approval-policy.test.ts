import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRuntime, parseArgs } from "../src/cli/bootstrap.ts";
import { ApprovalStore, grantKey } from "../src/permissions/approvals.ts";
import { decidePermission } from "../src/permissions/engine.ts";
import { emptyRuleSet, parseRule } from "../src/permissions/rules.ts";
import { startServer } from "../src/server/app.ts";
import { Logger } from "../src/util/log.ts";

test("managed permissions match the CLI, active session, Web settings and actual file effects", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jys-policy-"));
  const home = process.env.HARNESS_HOME;
  const managed = process.env.JYS_MANAGED_SETTINGS;
  t.after(async () => {
    if (home === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = home;
    if (managed === undefined) delete process.env.JYS_MANAGED_SETTINGS;
    else process.env.JYS_MANAGED_SETTINGS = managed;
    await rm(root, { recursive: true, force: true });
  });
  process.env.HARNESS_HOME = path.join(root, "home");
  process.env.JYS_MANAGED_SETTINGS = path.join(root, "policy.json");
  const policy = { sandboxMode: "read-only", permissionMode: "default", approvalPolicy: "never", autoApproveEdits: false };
  await writeFile(process.env.JYS_MANAGED_SETTINGS, JSON.stringify({ ...policy, permissions: { deny: ["Read(policy.json)"] } }));
  const script = path.join(root, "script.json");
  await writeFile(script, JSON.stringify([{ toolCalls: [
    { name: "Read", input: { file_path: "policy.json" } },
    { name: "Write", input: { file_path: "result.txt", content: "test" } },
  ] }, { text: "done" }]));
  const logger = new Logger("error");
  const args = parseArgs(["--workspace", root, "--script", script, "--provider", "mock",
    "--mode", "bypassPermissions", "--sandbox", "workspace-write", "--edits", "auto", "--approval", "ask"]);
  const { session } = await createRuntime({ args, logger, approve: async () => "allow" });
  session.setMode("bypassPermissions");
  session.setSandbox("workspace-write");
  session.applyBehavior({ autoApproveEdits: true, approvalPolicy: "ask" });
  assert.deepEqual({ permissionMode: session.mode, sandboxMode: session.sandboxMode,
    autoApproveEdits: session.autoApproveEdits, approvalPolicy: session.approvalPolicy }, policy);
  assert.equal(session.rules.deny[0]?.source, "policy");
  for await (const _ of session.send("check permissions", new AbortController().signal)) { /* drain */ }
  assert.deepEqual(session.approvals.history.map(r => r.reason), ["rule_deny", "tool_check_deny"]);
  await assert.rejects(readFile(path.join(root, "result.txt")), { code: "ENOENT" });
  const server = await startServer({ session, logger, port: 0, providerId: "mock", autoApprove: true });
  try {
    for (const route of ["settings", "config"]) {
      const res = await fetch(server.url + "api/" + route, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ approvalPolicy: "ask", scope: "workspace" }),
      });
      assert.equal(res.status, 403);
    }
    await assert.rejects(readFile(path.join(root, ".jysharness/settings.json")), { code: "ENOENT" });
  } finally {
    await server.close();
  }
});

test("approval keys bind input, tool, cwd and target; grants and journal stay bounded", () => {
  const store = new ApprovalStore();
  const task = store.beginTask();
  const key = grantKey("root", "Write", { content: "v1" }, "a");
  task.remember("session", key);
  for (const changed of [
    grantKey("root", "Write", { content: "v2" }, "a"), grantKey("root", "Edit", { content: "v1" }, "a"),
    grantKey("other", "Write", { content: "v1" }, "a"), grantKey("root", "Write", { content: "v1" }, "b"),
  ]) assert.equal(task.lookup(changed), undefined);
  for (let i = 0; i < 129; i++) {
    task.remember("session", "s" + i);
    task.remember("task", "t" + i);
    task.record({ tool: "Read", origin: "main", reason: String(i), behavior: "allow" });
  }
  assert.equal(store.size, 128);
  assert.equal(store.history.length, 100);
  assert.equal(store.history[0].reason, "29");
  assert.equal(task.lookup("t0"), undefined);
  assert.equal(task.lookup("s0"), undefined);
  assert.equal(task.lookup("t1"), "task");
  assert.equal(store.beginTask().lookup("s1"), "session");
  store.revoke();
  task.remember("session", key);
  assert.equal(task.current(), false);
  assert.equal(store.size, 0);
});

test("legacy modes and forced prompts preserve mandatory restrictions", () => {
  const base = { workspaceRoot: process.cwd(), sandboxMode: "workspace-write" as const, rules: emptyRuleSet() };
  const write = { toolName: "Write", input: { file_path: "notes.txt" }, isReadOnly: false };
  assert.equal(decidePermission(write, { ...base, mode: "acceptEdits" }).behavior, "allow");
  assert.equal(decidePermission(write, { ...base, mode: "dontAsk" }).behavior, "deny");
  base.rules.allow.push(parseRule("Write", "allow")!);
  assert.equal(decidePermission(write, { ...base, mode: "plan" }).reason, "mode_plan_deny");
  assert.equal(decidePermission({ ...write, hookAsk: "confirm" }, { ...base, mode: "bypassPermissions" }).reason, "hook_ask");
  base.rules.ask.push(parseRule("Write", "ask")!);
  assert.equal(decidePermission(write, { ...base, mode: "acceptEdits", approvalPolicy: "never" }).behavior, "deny");
  base.rules.deny.push(parseRule("Write", "deny")!);
  assert.equal(decidePermission(write, { ...base, mode: "bypassPermissions" }).reason, "rule_deny");
});
