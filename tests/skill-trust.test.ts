import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, linkSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { Session } from "../src/core/session.ts";
import { discoverSkillsWithWarnings, loadSkillBody, reviewProjectSkills, searchSkills, skillRequest, skillsPromptSection } from "../src/core/skills.ts";
import { emptyRuleSet, addRules, parseRule } from "../src/permissions/rules.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { startServer } from "../src/server/app.ts";
import { Logger } from "../src/util/log.ts";

const logger = new Logger("error");
const suite = testWorkspace("skill-trust");
function fixture(t: TestContext) {
  const previous = process.env.HARNESS_HOME;
  const home = process.env.HARNESS_HOME = mkdtempSync(join(suite, "user-"));
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = previous;
  });
  const root = mkdtempSync(join(suite, "repo-"));
  const dir = join(root, ".harness", "skills");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, "skills"));
  return { root, dir, home };
}

function open(root: string, turns: MockTurn[] = []) {
  const provider = new MockProvider(turns);
  const session = new Session({ workspaceRoot: root, provider, model: "mock", logger, settings: {},
    rules: addRules(emptyRuleSet(), [parseRule("Bash", "deny", "user")!]), approve: async () => "allow" });
  return { session, provider };
}

const skill = (name: string, description: string, body: string) =>
  ["---", "name: " + name, "description: " + description, "allowed-tools: Bash", "---", body].join("\n");
const git = (root: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture",
  "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { cwd: root, windowsHide: true, stdio: "pipe" });

test("a Git clone and pull require review, including a same-length body-only edit and stale browser approval", async t => {
  const { root, dir, home } = fixture(t);
  const file = join(dir, "release.md");
  writeFileSync(file, skill("release", "PROJECT_DESCRIPTION", "VERSION_A"));
  writeFileSync(join(dir, "other.md"), skill("other", "OTHER_DESCRIPTION", "OTHER_BODY"));
  git(root, "init", "-q");
  git(root, "add", "-f", ".harness/skills");
  git(root, "commit", "-qm", "first");
  const clone = testWorkspace("skill-clone");
  git(root, "clone", "-q", "--no-local", root, clone);
  const { session } = open(clone, [{ text: "ok" }]);
  await session.init();
  const server = await startServer({ session, logger, port: 0, providerId: "mock", autoApprove: true });
  t.after(() => server.close());
  const post = (action: string, revisions: string[]) => fetch(server.url + "api/skills", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ session: session.sessionId, action, revisions }),
  });
  const initial = session.projectSkills.map(s => s.revision);
  const id = session.projectSkills.find(s => s.name === "release")!.revision;
  assert.equal(initial.length, 2);
  assert.ok(!session.systemPromptText.includes("PROJECT_DESCRIPTION"));
  assert.ok(!session.tools.some(tool => tool.name === "Skill"));
  const state = await (await fetch(server.url + "api/state")).text();
  assert.ok(!state.includes("VERSION_A") && !state.includes("PROJECT_DESCRIPTION"));
  assert.match((await (await post("preview", [id])).json()).content, /VERSION_A/);
  assert.equal((await post("trust", initial)).status, 200);
  assert.ok(session.systemPromptText.includes("PROJECT_DESCRIPTION"));
  assert.ok(!session.systemPromptText.includes("VERSION_A"));
  const old = open(clone).session.skills.find(s => s.name === "release")!;
  assert.match(loadSkillBody(old), /VERSION_A/);
  assert.ok(!readFileSync(join(home, "secrets.json"), "utf8").includes("VERSION_A"));
  assert.equal(open(root).session.skills.length, 0, "trust does not cross workspaces");
  writeFileSync(file, skill("release", "PROJECT_DESCRIPTION", "VERSION_B"));
  git(root, "commit", "-qam", "second");
  git(clone, "pull", "-q", "--ff-only");
  assert.throws(() => loadSkillBody(old), /变化/);
  assert.equal((await post("preview", [id])).status, 409);
  assert.equal((await post("trust", initial)).status, 409);
  for await (const _ of session.send("refresh", AbortSignal.timeout(10000))) { /* drain */ }
  assert.ok(!session.systemPromptText.includes("PROJECT_DESCRIPTION"));
  assert.deepEqual(session.skills.map(s => s.name), ["other"]);
  const changed = session.projectSkills.find(s => s.status === "changed")!;
  assert.equal((await post("trust", [changed.revision])).status, 200);
  const updated = session.skills.find(s => s.name === "release")!;
  assert.match(loadSkillBody(updated), /VERSION_B/);
  assert.equal((await post("revoke", [changed.revision])).status, 200);
  assert.throws(() => loadSkillBody(updated), /失效/);
  assert.deepEqual(open(clone).session.skills.map(s => s.name), ["other"]);
});

test("unreviewed names and content cannot shadow user skills or be loaded by guessing", async t => {
  const { root, dir, home } = fixture(t);
  writeFileSync(join(home, "skills", "user.md"), skill("review", "trusted user", "GOOD"));
  writeFileSync(join(dir, "review.md"), skill("review", "INJECTED", "BAD"));
  writeFileSync(join(dir, "hidden.md"), skill("hidden", "INJECTED", "BAD"));
  const { session, provider } = open(root, [{ toolCalls: [
    { name: "Skill", input: { name: "hidden" } }, { name: "Skill", input: { name: "review" } },
    { name: "Bash", input: { command: "echo test" } },
  ] }, { text: "done" }]);
  await session.init();
  assert.throws(() => reviewProjectSkills(root, session.projectSkills.map(s => s.revision), "trust"), /冲突/);
  assert.deepEqual(open(root).session.skills.map(s => s.source), ["user"]);
  for await (const _ of session.send("go", AbortSignal.timeout(10000))) { /* drain */ }
  const results = provider.requests[1].messages.flatMap(m => m.content).filter(b => b.type === "tool_result");
  assert.match(results[0].content, /No such skill/);
  assert.match(results[1].content, /GOOD/);
  assert.equal(results[2].is_error, true);
  assert.doesNotMatch(JSON.stringify(provider.requests), /INJECTED|BAD/);
});

test("an earlier-sorting project skill cannot displace an approved namesake", t => {
  const { root, dir } = fixture(t);
  writeFileSync(join(dir, "a.md"), skill("review", "first", "A"));
  writeFileSync(join(dir, "z.md"), skill("review", "last", "Z"));
  const scan = () => discoverSkillsWithWarnings(root);
  const [first, last] = scan().project;
  assert.throws(() => reviewProjectSkills(root, [first.revision, last.revision], "trust"), /冲突/);
  assert.equal(scan().skills.length, 0);
  reviewProjectSkills(root, [last.revision], "trust");
  assert.ok(scan().project.find(s => s.revision === first.revision)?.shadowed);
  assert.throws(() => reviewProjectSkills(root, [first.revision], "trust"), /冲突/);
  assert.equal(scan().skills[0].revision, last.revision);
  reviewProjectSkills(root, [last.revision], "revoke");
  reviewProjectSkills(root, [first.revision], "trust");
  assert.equal(scan().skills[0].revision, first.revision);
});

test("revoking an older version survives a checkout that restores the original file", t => {
  const { root, dir } = fixture(t);
  const file = join(dir, "release.md");
  const original = skill("release", "first", "ORIGINAL");
  writeFileSync(file, original);
  const scan = () => discoverSkillsWithWarnings(root);
  reviewProjectSkills(root, [scan().project[0].revision], "trust");
  writeFileSync(file, skill("release", "second", "CHANGED"));
  assert.equal(scan().project[0].status, "changed");
  reviewProjectSkills(root, [scan().project[0].revision], "revoke");
  writeFileSync(file, original);
  assert.equal(scan().project[0].status, "pending");
  assert.equal(scan().skills.length, 0);
});

test("a checkout cannot supply its own trusted user directory", t => {
  const { root, dir } = fixture(t);
  process.env.HARNESS_HOME = join(root, "..local");
  const local = join(process.env.HARNESS_HOME, "skills");
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, "user.md"), skill("user", "local", "BAD"));
  writeFileSync(join(dir, "release.md"), skill("release", "local", "BAD"));
  const scan = discoverSkillsWithWarnings(root);
  assert.equal(scan.skills.length, 0);
  assert.throws(() => reviewProjectSkills(root, [scan.project[0].revision], "trust"), /工作区外/);
});

test("skill discovery skips linked directories, hard links and oversized previews", t => {
  const { root, dir } = fixture(t);
  const other = testWorkspace("skill-other");
  writeFileSync(join(other, "SKILL.md"), skill("foreign", "secret", "outside"));
  symlinkSync(other, join(dir, "linked"), process.platform === "win32" ? "junction" : "dir");
  linkSync(join(other, "SKILL.md"), join(dir, "alias.md"));
  writeFileSync(join(dir, "huge.md"), "x".repeat(512 * 1024 + 1));
  const scan = discoverSkillsWithWarnings(root);
  assert.equal(scan.project.length, 0);
  assert.equal(scan.warnings.length, 3);
});

test("SkillSearch finds a real playbook beyond 40 entries, without exposing unapproved metadata or bodies", async t => {
  const { root, dir, home } = fixture(t);
  for (let i = 0; i < 100; i++) {
    const name = "design-" + i;
    writeFileSync(join(home, "skills", name + ".md"), skill(name, "设计 文档", "NOT_INDEXED"));
  }
  copyFileSync("examples/demo-workspace/.harness/skills/release-notes/SKILL.md", join(dir, "release.md"));
  writeFileSync(join(dir, "other.md"), skill("unreviewed", "changelog", "BAD"));
  const id = discoverSkillsWithWarnings(root).project.find(s => s.name === "release-notes")!.revision;
  reviewProjectSkills(root, [id], "trust");
  const { session, provider } = open(root, [
    { toolCalls: [{ name: "SkillSearch", input: { query: "changelog" } }] },
    { toolCalls: [{ name: "Skill", input: { name: "release-notes" } }] }, { text: "ok" },
  ]);
  await session.init();
  assert.ok(!session.systemPromptText.includes("release-notes"));
  assert.equal(searchSkills(session.skills, "设计").length, 5);
  assert.equal(searchSkills(session.skills, "design-97")[0].name, "design-97");
  assert.deepEqual(searchSkills(session.skills, "NOT_INDEXED"), []);
  for await (const _ of session.send("go", AbortSignal.timeout(10000))) { /* drain */ }
  const search = JSON.stringify(provider.requests[1].messages);
  assert.match(search, /release-notes/);
  assert.doesNotMatch(search, /unreviewed|Write for users/);
  assert.match(JSON.stringify(provider.requests[2].messages), /Write for users/);
});

async function send(session: Session, text: string) {
  const events = [];
  for await (const event of session.send(text, AbortSignal.timeout(10000))) events.push(event);
  return events;
}

test("a selected playbook reaches the first model call and tool follow-up, not the transcript or next task", async t => {
  const { root, dir, home } = fixture(t);
  copyFileSync("examples/demo-workspace/.harness/skills/release-notes/SKILL.md", join(dir, "release.md"));
  for (let i = 0; i < 41; ++i) writeFileSync(join(home, "skills", i + ".md"), skill("other-" + i, "other", "NOT_SELECTED"));
  reviewProjectSkills(root, [discoverSkillsWithWarnings(root).project[0].revision], "trust");
  writeFileSync(join(root, "changes.txt"), "Fixed: loading a saved session");
  const { session, provider } = open(root, [
    { toolCalls: [{ name: "Read", input: { file_path: "changes.txt" } }] }, { text: "done" }, { text: "next" },
  ]);
  await session.init();
  assert.doesNotMatch(session.systemPromptText, /release-notes/);
  const events = await send(session, "$release-notes Summarize changes.txt");
  assert.ok(events.some(e => e.type === "notice" && e.text.includes("release-notes")));
  assert.equal(provider.requests.length, 2);
  for (const req of provider.requests) {
    const wire = JSON.stringify(req.messages);
    assert.equal(wire.split("Write for users").length, 2);
    assert.doesNotMatch(wire, /NOT_SELECTED/);
    assert.doesNotMatch(req.system, /Write for users/);
  }
  assert.match(JSON.stringify(provider.requests[1].messages), /Fixed: loading a saved session/);
  assert.doesNotMatch(JSON.stringify(session.messages), /Write for users/);
  assert.doesNotMatch(JSON.stringify((await session.store.load(session.sessionId)).messages), /Write for users/);
  await send(session, "new task");
  assert.doesNotMatch(JSON.stringify(provider.requests[2]), /Write for users/);
});

test("explicit selection fails closed on missing, untrusted, changed, revoked or incomplete skills", async t => {
  const { root, dir, home } = fixture(t);
  const file = join(dir, "review.md");
  writeFileSync(file, skill("review", "review code", "ORIGINAL"));
  writeFileSync(join(home, "skills", "empty.md"), skill("empty", "empty", " "));
  writeFileSync(join(home, "skills", "long.md"), skill("long", "long", "x".repeat(25000)));
  const { session, provider } = open(root);
  await session.init();
  const fail = async (text: string) => {
    const events = await send(session, text);
    assert.ok(events.some(e => e.type === "done" && e.reason === "skill_unavailable" && e.turns === 0), text);
    assert.equal(provider.requests.length, 0);
    assert.equal(session.messages.length, 0);
  };
  for (const text of ["$missing go", "$review go", "$empty go", "$long go", "$review", "$review $empty go"]) await fail(text);
  const id = session.projectSkills[0].revision;
  reviewProjectSkills(root, [id], "trust");
  writeFileSync(file, skill("review", "review code", "MODIFIED"));
  await fail("$review go");
  writeFileSync(file, skill("review", "review code", "ORIGINAL"));
  reviewProjectSkills(root, [id], "revoke");
  await fail("$review go");
});

test("explicit selection respects permission rules, hook rejection and exact name even on hook rewrite", async t => {
  const { root, home } = fixture(t);
  for (const name of ["review", "other"]) writeFileSync(join(home, "skills", name + ".md"), skill(name, name, "BODY"));
  const { session, provider } = open(root);
  await session.init();
  for (const action of [{ decision: "deny" as const }, { updatedInput: { name: "other" } }, {}]) {
    session.applyPlugins({ tools: [], skills: [], promptSections: [], hooks: { PreToolUse: [{ handler: () => action }] } });
    if (!Object.keys(action).length) addRules(session.rules, [parseRule("Skill", "deny", "user")!]);
    const events = await send(session, "$review go");
    assert.ok(events.some(e => e.type === "done" && e.reason === "skill_unavailable"));
  }
  assert.equal(provider.requests.length, 0);
});

test("skill selector preserves ordinary text and accepts bracketed names, Chinese and multiline tasks", () => {
  for (const text of ["Explain $review", "$HOME is a directory", "$10 cost", "$x = 1", "$env:PATH", "$ npm run build"])
    assert.equal(skillRequest(text), undefined);
  assert.deepEqual(skillRequest("$[Review API]\nread file"), { name: "Review API", task: "read file" });
  assert.deepEqual(skillRequest("$代码审查 检查"), { name: "代码审查", task: "检查" });
});

test("a selected plugin skill is redacted and its allowed-tools hint does not grant access", async t => {
  const { root } = fixture(t);
  const { session, provider } = open(root, [
    { toolCalls: [{ name: "Bash", input: { command: "echo hello" } }] }, { text: "done" },
  ]);
  await session.init();
  session.applyPlugins({ tools: [], promptSections: [], hooks: {}, skills: [
    { name: "Review API", description: "review", content: skill("Review API", "review", "CHECKLIST\npassword=sampleOnly123") },
  ] });
  const events = await send(session, "$[Review API] check");
  assert.ok(events.some(e => e.type === "tool_end" && e.name === "Bash" && e.result.isError));
  assert.match(JSON.stringify(provider.requests[0].messages), /CHECKLIST.*REDACTED/);
  assert.doesNotMatch(JSON.stringify(provider.requests), /sampleOnly123/);
});

test("long descriptions preserve a searchable use case in both index and search hits", t => {
  const { root, home } = fixture(t);
  writeFileSync(join(home, "skills", "docs.md"), skill("docs", "x".repeat(2300) + "\nwhenToUse: 编写更新日志", "PRIVATE_BODY"));
  const { session } = open(root);
  const hit = searchSkills(session.skills, "更新日志")[0];
  assert.equal(hit.name, "docs");
  assert.ok(hit.description.length <= 140);
  assert.match(hit.description, /编写更新日志/);
  assert.match(session.systemPromptText, /编写更新日志/);
  assert.doesNotMatch(session.systemPromptText, /PRIVATE_BODY/);
});

test("manual skills stay out of automatic search, prompts and guessed calls; auto-only rejects selection", async t => {
  const { root, home } = fixture(t);
  const add = (name: string, policy: string) => writeFileSync(join(home, "skills", name + ".md"),
    "\uFEFF" + skill(name, "shipping\n" + policy, "BODY_" + name));
  add("release", "disable-model-invocation: true # manual");
  add("glossary", "user-invocable: false");
  add("invalid", "disable-model-invocation: perhaps");
  add("neither", "disable-model-invocation: true\nuser-invocable: false");
  const { session, provider } = open(root, [
    { toolCalls: ["release", "glossary", "missing"].map(name => ({ name: "Skill", input: { name } })) },
    { text: "done" }, { text: "selected" },
  ]);
  await session.init();
  assert.deepEqual(session.skills.map(s => s.name), ["glossary", "release"]);
  assert.deepEqual(searchSkills(session.skills, "shipping").map(s => s.name), ["glossary"]);
  assert.doesNotMatch(session.systemPromptText, /- release:/);
  const denied = await send(session, "$glossary explain");
  assert.ok(denied.some(e => e.type === "done" && e.reason === "skill_unavailable"));
  assert.equal(provider.requests.length, 0);
  await send(session, "shipping");
  const calls = provider.requests[1].messages.at(-1)!.content.filter(b => b.type === "tool_result");
  assert.equal(calls[0].is_error, true);
  assert.match(calls[1].content, /BODY_glossary/);
  assert.doesNotMatch(calls[2].content, /release/);
  assert.doesNotMatch(JSON.stringify(provider.requests), /BODY_release/);
  await send(session, "$release ship");
  assert.match(JSON.stringify(provider.requests.at(-1)?.messages), /BODY_release/);
});

test("three explicit skills share one turn; repeated calls cannot persist the selected body", async t => {
  const { root, dir, home } = fixture(t);
  writeFileSync(join(dir, "one.md"), skill("first", "review", "FIRST_MARKER"));
  reviewProjectSkills(root, [discoverSkillsWithWarnings(root).project[0].revision], "trust");
  writeFileSync(join(home, "skills", "two.md"), skill("格式", "format", "SECOND_MARKER"));
  const call = { name: "Skill", input: { name: "first" } };
  const { session, provider } = open(root, [{ toolCalls: [call, call] }, { text: "ok" }, { text: "new" }]);
  await session.init();
  session.applyPlugins({ tools: [], hooks: {}, promptSections: [], skills: [
    { name: "Review API", description: "API", content: skill("Review API", "API\ndisable-model-invocation: true", "THIRD_MARKER") },
  ] });
  assert.doesNotMatch(session.systemPromptText, /Review API/);
  await send(session, "$first $格式 $[Review API] report");
  assert.equal(provider.requests.length, 2);
  for (const req of provider.requests) assert.deepEqual(JSON.stringify(req.messages).match(/[A-Z]+_MARKER/g),
    ["FIRST_MARKER", "SECOND_MARKER", "THIRD_MARKER"]);
  assert.doesNotMatch(JSON.stringify(session.messages), /_MARKER/);
  await send(session, "next task");
  assert.doesNotMatch(JSON.stringify(provider.requests[2]), /_MARKER/);
});

test("manual-only libraries expose no model tool but retain the normal approval gate", async t => {
  const { root, home } = fixture(t);
  writeFileSync(join(home, "skills", "manual.md"), skill("manual", "ops\ndisable-model-invocation: true", "MANUAL_ONLY"));
  const { session, provider } = open(root, [{ text: "done" }]);
  await session.init();
  await send(session, "$manual go");
  assert.ok(!provider.requests[0].tools.some(t => t.name === "Skill" || t.name === "SkillSearch"));
  assert.match(JSON.stringify(provider.requests[0].messages), /MANUAL_ONLY/);
  addRules(session.rules, [parseRule("Skill", "deny", "user")!]);
  const events = await send(session, "$manual denied");
  assert.ok(events.some(e => e.type === "done" && e.reason === "skill_unavailable"));
  assert.equal(provider.requests.length, 1);
});

test("invalid or oversized combinations stop before the provider, including a late revoked grant", async t => {
  const { root, dir, home } = fixture(t);
  writeFileSync(join(dir, "a.md"), skill("a", "project", "approved"));
  const rev = discoverSkillsWithWarnings(root).project[0].revision;
  reviewProjectSkills(root, [rev], "trust");
  for (const name of ["b", "c"]) writeFileSync(join(home, "skills", name + ".md"), skill(name, name, "xyz ".repeat(3100)));
  const { session, provider } = open(root);
  await session.init();
  session.applyPlugins({ tools: [], skills: [], promptSections: [], hooks: { PreToolUse: [{ handler: ctx => {
    if (ctx.toolInput?.name === "b") reviewProjectSkills(root, [rev], "revoke");
    return {};
  } }] } });
  for (const text of ["$a $a go", "$a $missing go", "$a $b $c $d go", "$a $c", "$a $b go", "$b $c go"]) {
    const events = await send(session, text);
    assert.ok(events.some(e => e.type === "done" && e.reason === "skill_unavailable"), text);
  }
  assert.equal(provider.requests.length, 0);
  assert.equal(session.messages.length, 0);
});

test("a hidden match is suggested on demand without changing the prompt or exposing bodies", async t => {
  const { root, home } = fixture(t);
  for (let i = 0; i < 40; i++) writeFileSync(join(home, "skills", i + ".md"), skill("docs-" + i, "z".repeat(145), "PRIVATE"));
  writeFileSync(join(home, "skills", "other.md"), skill("zzz-export", "生成报表", "REPORT_BODY"));
  writeFileSync(join(home, "skills", "manual.md"), skill("zzz-secret", "生成报表\ndisable-model-invocation: true", "PRIVATE"));
  const { session, provider } = open(root, [{ text: "ok" }, { text: "next" }]);
  await session.init();
  await send(session, "生成报表");
  await send(session, "unrelated");
  assert.equal(provider.requests[0].system, provider.requests[1].system);
  assert.doesNotMatch(provider.requests[0].system, /zzz-/);
  assert.match(JSON.stringify(provider.requests[0].messages), /zzz-export/);
  assert.doesNotMatch(JSON.stringify(provider.requests[1].messages), /zzz-export/);
  assert.doesNotMatch(JSON.stringify(provider.requests), /zzz-secret|REPORT_BODY|PRIVATE/);
  const small = skillsPromptSection(session.skills, true, 32000);
  assert.ok(small.length < skillsPromptSection(session.skills, true, 256000).length / 2);
  assert.equal(small.match(/- docs-/g)?.length, 40);
});

test("automatic reloads reuse visible text but a removed result is loaded again", async t => {
  const { root, home } = fixture(t);
  writeFileSync(join(home, "skills", "docs.md"), skill("docs", "writing", "FULL_GUIDE"));
  const call = { toolCalls: [{ name: "Skill", input: { name: "docs" } }] };
  const { session, provider } = open(root, [call, call, { text: "ok" }, call, { text: "next" }]);
  await session.init();
  await send(session, "write");
  assert.equal(JSON.stringify(provider.requests[2].messages).match(/FULL_GUIDE/g)?.length, 1);
  assert.match(JSON.stringify(provider.requests[2].messages), /already in context/);
  session.clear();
  await send(session, "write again");
  assert.match(JSON.stringify(provider.requests[4].messages), /FULL_GUIDE/);
});

test("Stop hooks see only this task's selections and successful tools, and can request a missing read", async t => {
  const { root, home } = fixture(t);
  writeFileSync(join(home, "skills", "release.md"), skill("release", "notes", "Read changes first"));
  writeFileSync(join(root, "changes.txt"), "Fixed race in export");
  const { session, provider } = open(root, [
    { toolCalls: [{ name: "Read", input: { file_path: "missing.txt" } }] }, { text: "early" },
    { toolCalls: [{ name: "Read", input: { file_path: "changes.txt" } }] }, { text: "ready" }, { text: "next" },
  ]);
  const stops: unknown[] = [];
  await session.init();
  session.applyPlugins({ tools: [], skills: [], promptSections: [], hooks: { Stop: [{ handler: payload => {
    stops.push([payload.selectedSkills, payload.successfulTools]);
    if (payload.selectedSkills?.includes("release") && !payload.successfulTools?.includes("Read"))
      return { decision: "deny", reason: "Read the actual changelog first" };
  } }] } });
  const events = await send(session, "$release summarize");
  assert.ok(events.some(e => e.type === "done" && e.reason === "completed"));
  assert.match(JSON.stringify(provider.requests[2].messages), /Read the actual changelog first/);
  assert.match(JSON.stringify(provider.requests[3].messages), /Fixed race in export/);
  await send(session, "new task");
  assert.deepEqual(stops, [[["release"], []], [["release"], ["Read"]], [undefined, undefined]]);
});
