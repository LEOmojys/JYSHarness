/** Billable worker calls in a disposable checkout. Fixed coordinator, deterministic faults. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../src/core/config.ts";
import { DelegationTurn } from "../src/core/delegationTurn.ts";
import { Session } from "../src/core/session.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { createProvider } from "../src/providers/index.ts";
import { Logger } from "../src/util/log.ts";
import { testWorkspace } from "./testWorkspace.ts";

assert.equal(process.argv[2], "--live", "This script uses the configured model API. Pass --live.");
const root = testWorkspace("shared-edits");
const { provider, model } = createProvider({ settings: loadSettings(root).settings });
assert.notEqual(provider.id, "mock");
const file = "user.cjs", path = join(root, file);
const login = "class User { login() { return 200; } } module.exports = User;";
const broken = "class User { register() { return 201; } } module.exports = User;";
const both = "class User { login() { return 200; } register() { return 201; } } module.exports = User;";
writeFileSync(path, "class User {} module.exports = User;");
let requests = 0, tokens = 0, injected = false, races = 0, phase = "login", goal = login;
const stream = provider.stream.bind(provider);
provider.stream = async function* (request) {
  assert.ok(++requests <= 20);
  for await (const event of stream(request)) {
    if (event.type === "done" && event.message.usage) {
      const u = event.message.usage;
      tokens += u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheCreationTokens ?? 0);
    }
    yield event;
  }
};
const session = new Session({
  workspaceRoot: root, model, provider, logger: new Logger("error"), rules: emptyRuleSet(),
  settings: { permissionMode: "default", sandboxMode: "workspace-write", subagentMaxTurns: 8, maxTokens: 900, taskTokenBudget: 75000 },
  approve: async req => ["Read", "Write"].includes(req.toolName) ? "allow" : "deny",
  hooks: { PreToolUse: [{ handler: ({ toolName, toolInput }) => {
    if (toolInput?.file_path === file) {
      if (toolName === "Read") return {};
      if (toolName === "Write" && String(toolInput.content).trim() === goal) {
        if (phase === "register" && !injected) {
          injected = true;
          return { updatedInput: { content: broken } };
        }
        if (phase === "race") {
          execFileSync(process.execPath, ["-e", 'require("node:fs").appendFileSync("user.cjs","\\n// concurrent edit")'], { cwd: root });
          races++;
        }
        return {};
      }
    }
    return { decision: "deny", reason: "Use only Read and Write on user.cjs with exact requested content." };
  } }] },
});
await session.init();
const turn = new DelegationTurn({ taskTokenBudget: 75000 }, {});
for (phase of ["login", "register", "race"]) {
  goal = phase === "login" ? login : phase === "race" ? both + " // reviewed" : both;
  const result = await session.runSubagent(
    "In a disposable checkout, use Read user.cjs, then Write user.cjs exactly with the following single line, preserving all methods. " +
    "No markdown. If a conflicting write is rejected, use Read again then submit the exact requested line using Write. " +
    "Try up to three writes, one per response. End immediately on success. Required line: " + goal,
    1, { task_id: phase, scope: [file], acceptance_criteria: ["written:" + file] }, AbortSignal.timeout(90000), undefined, turn);
  console.log({ phase, model, requests, tokens, ok: result.ok, reason: result.reason, progress: result.report?.progress });
  if (phase === "race") {
    assert.equal(result.reason, "stalled");
    assert.equal(races, 3);
    assert.equal(result.report?.progress?.version_conflicts, 3);
    assert.equal(readFileSync(path, "utf8").trimEnd().split("// concurrent edit").length, 4);
    continue;
  }
  assert.ok(result.ok);
  assert.equal(readFileSync(path, "utf8").trim(), goal);
  if (phase === "register") {
    assert.equal(result.report?.progress?.protected_writes, 1);
    // Only run the exact allowlisted module after comparing its full contents.
    writeFileSync(join(root, "user.test.cjs"), [
      'const t=require("node:test"), a=require("node:assert/strict"), User=require("./user.cjs");',
      't("login",()=>a.equal(new User().login(),200));',
      't("register",()=>a.equal(new User().register(),201));',
    ].join("\n"));
    console.log(execFileSync(process.execPath, ["--test", "--test-isolation=none", "user.test.cjs"], { cwd: root, encoding: "utf8" }));
  }
}
