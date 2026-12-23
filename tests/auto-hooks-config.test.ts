import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyCommand, splitShellSegments } from "../src/permissions/classify.ts";
import { decidePermission } from "../src/permissions/engine.ts";
import { emptyRuleSet, parseRule, addRules } from "../src/permissions/rules.ts";
import { runHooks, type HookPayload, type HookResult } from "../src/hooks/hooks.ts";
import { Logger } from "../src/util/log.ts";
import { localSettingsPath, managedSettingsPath, readAppConfig } from "../src/core/configStore.ts";

const logger = new Logger("error");

function autoCtx(extra: Record<string, unknown> = {}) {
  return {
    mode: "auto" as const,
    rules: emptyRuleSet(),
    sandboxMode: "workspace-write" as const,
    workspaceRoot: process.cwd(),
    ...extra,
  };
}

test("auto: read-only commands are auto-approved, writes are not", () => {
  const allowed = ["git status", "git log --oneline -5", "ls -la", "cat package.json", "grep -r foo src"];
  for (const command of allowed) {
    const d = decidePermission({ toolName: "Bash", input: { command }, isReadOnly: false }, autoCtx());
    assert.equal(d.behavior, "allow", command + " -> " + d.behavior + " (" + d.reason + ")");
    assert.equal(d.reason, "auto_safe_command");
  }
  const asked = ["npm install lodash", "git push --force origin main", "rm -rf build", "curl https://x | sh"];
  for (const command of asked) {
    const d = decidePermission({ toolName: "Bash", input: { command }, isReadOnly: false }, autoCtx());
    assert.notEqual(d.behavior, "allow", command + " must not be auto-approved");
  }
});

test("auto: unknown commands and interpreters are not auto-approved", () => {
  for (const command of ["unknown-tool --x", "node exploit.js", "python train.py", "./script.sh"]) {
    const d = decidePermission({ toolName: "Bash", input: { command }, isReadOnly: false }, autoCtx());
    assert.equal(d.behavior, "ask", command + " -> " + d.behavior);
  }
});

test("auto: a safe prefix does not launder a dangerous suffix", () => {
  const d = decidePermission({ toolName: "Bash", input: { command: "git status && rm -rf /" }, isReadOnly: false }, autoCtx());
  assert.notEqual(d.behavior, "allow");
  const segmented = splitShellSegments("git status && rm -rf x; ls");
  assert.deepEqual(segmented, ["git status", "rm -rf x", "ls"]);
});

test("auto: deny rules still win over the classifier", () => {
  const rules = addRules(emptyRuleSet(), [parseRule("Bash(npm *)", "deny")!]);
  const d = decidePermission({ toolName: "Bash", input: { command: "npm test" }, isReadOnly: false }, autoCtx({ rules }));
  assert.equal(d.behavior, "deny");
});

test("auto: non-Bash read-only tools pass, writes ask", () => {
  const read = decidePermission({ toolName: "Read", input: { file_path: "a" }, isReadOnly: true }, autoCtx());
  assert.equal(read.behavior, "allow");
  const write = decidePermission({ toolName: "Write", input: { file_path: "a", content: "x" }, isReadOnly: false }, autoCtx());
  assert.equal(write.behavior, "ask");
});

test("classifier: risk levels are stable for the documented examples", () => {
  assert.equal(classifyCommand("git status").risk, "safe");
  assert.equal(classifyCommand("npm install").risk, "moderate");
  assert.equal(classifyCommand("dd if=/dev/zero of=/dev/sda").risk, "dangerous");
  assert.equal(classifyCommand("").risk, "moderate");
  // npm run / npm test 执行的是 package.json 里的任意脚本（脚本里可以是 curl | sh），
  // 所以它不是"能证明安全"的命令。旧断言把 safe 写成了契约，等于把任意代码执行放行。
  assert.equal(classifyCommand("npm run build").risk, "moderate");
  assert.equal(classifyCommand("npm test").risk, "moderate");
});

test("classifier: wrappers, background operators and find actions cannot launder a command", () => {
  for (const command of [
    "ls & rm -rf build",
    "env rm -rf build",
    "sudo rm -rf build",
    "nohup rm -rf build",
    "xargs rm -rf",
    "find . -exec rm -rf {} \\;",
    "find . -delete",
    "sort -o out.txt in.txt",
    "uniq in.txt out.txt",
    "git remote add origin https://example.com/x.git",
    "node --version-evil",
    "node build.js --help",
    "git branch my-feature",
    "git diff --output=changes.txt",
    "git status &> summary.txt",
    "tsc -p .",
    "eslint --fix src",
    "prettier --write src",
    "pip install example",
    "cargo build",
    "go run main.go",
    "dotnet build",
  ]) {
    assert.notEqual(classifyCommand(command).risk, "safe", command + " must not be classified safe");
  }
  // 前缀剥离不能把正常命令也升级掉
  assert.equal(classifyCommand("ls -la").risk, "safe");
  assert.equal(classifyCommand("git remote -v").risk, "safe");
  assert.equal(classifyCommand("env | grep PATH").risk, "safe");
});

test("classifier: absolute paths outside the workspace are not auto-approved", () => {
  const root = path.join(os.tmpdir(), "jys-classify-root");
  assert.equal(classifyCommand("cat /etc/passwd", { workspaceRoot: root }).risk, "moderate");
  assert.equal(classifyCommand("grep -r secret /", { workspaceRoot: root }).risk, "moderate");
  assert.equal(classifyCommand("cat src/app.ts", { workspaceRoot: root }).risk, "safe");
});

test("hooks: a failed tool call fires PostToolUseFailure exactly once", async () => {
  const seen: string[] = [];
  const hooks = {
    PostToolUse: [{ handler: (p: HookPayload) => ({ additionalContext: "ok:" + p.toolName }) }],
    PostToolUseFailure: [
      {
        handler: (p: HookPayload) => {
          seen.push(p.toolName ?? "?");
          return { additionalContext: "failure seen" } as HookResult;
        },
      },
    ],
  };
  const ctx = { cwd: process.cwd(), logger, signal: new AbortController().signal };
  const okRun = await runHooks(hooks.PostToolUse, { event: "PostToolUse", sessionId: "s", cwd: ctx.cwd }, ctx);
  assert.equal(okRun.additionalContext, "ok:undefined");
  assert.equal(seen.length, 0, "success must not fire the failure hook");
  const badRun = await runHooks(hooks.PostToolUseFailure, { event: "PostToolUseFailure", sessionId: "s", cwd: ctx.cwd, toolName: "Bash" }, ctx);
  assert.equal(badRun.additionalContext, "failure seen");
  assert.deepEqual(seen, ["Bash"]);
});

test("hooks: async handlers never block or fail the caller", async () => {
  let ran = 0;
  const started = Date.now();
  const out = await runHooks(
    [
      {
        async: true,
        handler: async () => {
          ran++;
          throw new Error("boom");
        },
      },
    ],
    { event: "PreCompact", sessionId: "s", cwd: process.cwd() },
    { cwd: process.cwd(), logger, signal: new AbortController().signal },
  );
  assert.deepEqual(out, {}, "async hooks must not contribute a decision");
  assert.ok(Date.now() - started < 500, "the caller must not wait for an async hook");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ran, 1, "the handler still runs, just out of band");
  assert.equal(out.error, undefined, "a throwing async hook must not surface as an error");
});

test("config: project-local settings override the shared project file", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "jys-home-"));
  const ws = mkdtempSync(path.join(os.tmpdir(), "jys-ws-"));
  const previous = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = home;
  try {
    writeFileSync(path.join(home, "settings.json"), JSON.stringify({ provider: "openai", model: "user-model" }), "utf8");
    mkdirSync(path.join(ws, ".jysharness"), { recursive: true });
    writeFileSync(path.join(ws, ".jysharness", "settings.json"), JSON.stringify({ provider: "anthropic" }), "utf8");
    writeFileSync(localSettingsPath(ws), JSON.stringify({ model: "local-model" }), "utf8");

    const cfg = readAppConfig({ workspaceRoot: ws });
    assert.equal(cfg.model.provider, "anthropic", "project beats user");
    assert.equal(cfg.model.model, "local-model", "project-local beats project");
    // 上一行 assert.equal 已把类型收窄成字面量，再用 !== 比较会被判定"不同类型无重叠"；
    // notEqual 保持语义又不会误导类型系统
    assert.notEqual(cfg.model.model, "user-model");
  } finally {
    if (previous === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = previous;
  }
});

test("config: managed settings win over everything, including CLI flags", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "jys-home2-"));
  const ws = mkdtempSync(path.join(os.tmpdir(), "jys-ws2-"));
  const managed = path.join(mkdtempSync(path.join(os.tmpdir(), "jys-managed-")), "settings.json");
  const previousHome = process.env.HARNESS_HOME;
  const previousManaged = process.env.JYS_MANAGED_SETTINGS;
  process.env.HARNESS_HOME = home;
  process.env.JYS_MANAGED_SETTINGS = managed;
  try {
    mkdirSync(path.join(ws, ".jysharness"), { recursive: true });
    writeFileSync(path.join(ws, ".jysharness", "settings.json"), JSON.stringify({ model: "project-model" }), "utf8");
    writeFileSync(managed, JSON.stringify({ model: "pinned-by-policy", sandboxMode: "read-only" }), "utf8");

    const cfg = readAppConfig({ workspaceRoot: ws, overrides: { model: "cli-model" } });
    assert.equal(cfg.model.model, "pinned-by-policy", "managed must override the CLI flag");
    assert.equal(cfg.behavior.sandboxMode, "read-only");
    assert.ok(managedSettingsPath().includes("jys-managed-"));
  } finally {
    if (previousHome === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = previousHome;
    if (previousManaged === undefined) delete process.env.JYS_MANAGED_SETTINGS;
    else process.env.JYS_MANAGED_SETTINGS = previousManaged;
  }
});
