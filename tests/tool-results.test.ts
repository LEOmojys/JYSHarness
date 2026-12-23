import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { Session } from "../src/core/session.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { microcompact } from "../src/context/compaction.ts";
import { projectModelHistory } from "../src/context/modelHistory.ts";
import { emptyRuleSet, parseRule } from "../src/permissions/rules.ts";
import { ResultArchive, type ResultRef } from "../src/session/toolResults.ts";
import { ResultAccess, ReadToolResult } from "../src/tools/resultAccess.ts";
import { capturePipe } from "../src/util/capturePipe.ts";
import { guardPath } from "../src/sandbox/paths.ts";
import type { Tool, ToolContext, ToolResult } from "../src/tools/types.ts";
import { Logger } from "../src/util/log.ts";

const logger = new Logger("error");
const signal = new AbortController().signal;
const suite = testWorkspace("output-cache");
function fixture(t: TestContext) {
  const root = mkdtempSync(join(suite, "case-"));
  const home = join(root, "home");
  const original = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = home;
  t.after(() => {
    if (original === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = original;
  });
  return { root, dir: join(home, "tool-results") };
}

async function session(root: string, turns: MockTurn[], sessionId?: string, allow = false) {
  const provider = new MockProvider(turns);
  const s = new Session({ workspaceRoot: root, model: provider.model, provider, sessionId,
    settings: { permissionMode: "bypassPermissions", sandboxMode: "workspace-write", maxTurns: 8 },
    rules: emptyRuleSet(), logger, approve: async () => allow ? "allow" : "deny" });
  await s.init();
  return s;
}

async function send(s: Session, next?: (result: ToolResult) => void) {
  const results: ToolResult[] = [];
  for await (const ev of s.send("inspect", AbortSignal.timeout(30_000))) {
    if (ev.type === "tool_end") { results.push(ev.result); next?.(ev.result); }
    if (ev.type === "done") assert.equal(ev.reason, "completed");
  }
  return results;
}

const lookup = (result_id = "", extra = {}) => ({ name: "ReadToolResult", input: { result_id, ...extra } });
const done = { text: "done" };
const refOf = (content: string) => content.match(/result_id=(result_[0-9a-f]{32}(?:_partial)?)/)?.[1];

test("a plugin result can be searched without replay, survives compaction, and stays private across resumes", async t => {
  const { root, dir } = fixture(t);
  const find = lookup("", { pattern: "needle", context: 1 });
  const s = await session(root, [{ toolCalls: [{ name: "Verbose", input: {} }] }, { toolCalls: [find] }, done]);
  let calls = 0;
  const plugin: Tool = { name: "Verbose", description: "logs", isReadOnly: true, isConcurrencySafe: () => true,
    inputSchema: { type: "object" }, async call() {
      calls++;
      return { content: "progress\n".repeat(5000) + "before\nNEEDLE sample\nafter\npassword=hidden-value\n" + "progress\n".repeat(5000) };
    } };
  s.setExtensionTools([plugin]);
  const [summary, page] = await send(s, result => {
    if (!find.input.result_id) find.input.result_id = refOf(result.content) ?? "";
  });
  const id = find.input.result_id;
  assert.ok(id);
  assert.equal(calls, 1);
  assert.ok(summary.content.length < 6500);
  assert.doesNotMatch(summary.content, /NEEDLE/);
  assert.match(page.content, /5001\tbefore\n5002\tNEEDLE sample\n5003\tafter/);
  assert.match(JSON.stringify(microcompact(s.messages, 0).messages.filter(m => m.role === "user")), new RegExp(id));
  const projected = projectModelHistory(s.messages, { overflow: true });
  const preview = projected.flatMap(m => m.content).find(b => b.type === "tool_result");
  assert.ok(preview && preview.content.length < 1500);
  assert.match(preview.content, new RegExp(id));
  const [file] = readdirSync(dir);
  const stored = readFileSync(join(dir, file), "utf8");
  assert.doesNotMatch(stored, /hidden-value/);
  assert.match(stored, /REDACTED/);
  assert.equal(guardPath(join(dir, file), { access: "read", policy: { workspaceRoot: root, mode: "danger-full-access" } }).decision?.behavior, "deny");
  const turns = () => [{ toolCalls: [lookup(id, { offset: 5002, limit: 1 })] }, done];
  assert.ok((await send(await session(root, turns(), s.sessionId)))[0].isError);
  const resumed = await session(root, turns(), s.sessionId, true);
  assert.match((await send(resumed))[0].content, /5002\tNEEDLE sample/);
  assert.ok((await send(await session(root, turns(), undefined, true)))[0].isError);
  await resumed.store.remove(s.sessionId);
  assert.deepEqual(readdirSync(dir), []);
});

test("capture masks secrets across chunks, quotes, PEM lines and UTF-8 byte boundaries", async t => {
  const { root, dir } = fixture(t);
  const archive = new ResultArchive(root, "s", root);
  const sink = archive.capture(0);
  const data = Buffer.from("中文🙂\napi_key=not-public\nTOKEN=\"line1\nline2\"\n-----BEGIN PRIVATE KEY-----\nprivate-body\n-----END PRIVATE KEY-----\nnext\n");
  const chunks = Readable.from((async function* () {
    for (const byte of data) yield Buffer.from([byte]);
  })(), { objectMode: false });
  let preview = "";
  await capturePipe(chunks, false, chunk => { preview += chunk.toString(); }, sink);
  const ref = await sink.finish();
  assert.ok(ref);
  assert.match(preview, /中文🙂/);
  assert.doesNotMatch(preview, /not-public|line1|line2|private-body|�/);
  assert.equal(readFileSync(join(dir, readdirSync(dir)[0]), "utf8"), preview);
});

test("private quotas, global LRU, partial UTF-8, expiration, and stale captures", async t => {
  const { root, dir } = fixture(t);
  const limits = { file: 11, session: 16, total: 22, ttl: 60_000 };
  const a = new ResultArchive(root, "a", root, limits), b = new ResultArchive(root, "b", root, limits);
  async function put(store: ResultArchive, text: string) {
    const capture = store.capture(0);
    await capture.write(text);
    return (await capture.finish())!;
  }
  const first = await put(a, "123456789中文");
  assert.ok(first.partial);
  assert.equal((await a.read(first.id, signal))?.text, "123456789");
  assert.equal(await b.read(first.id, signal), undefined);
  assert.equal(await a.read("../" + first.id, signal), undefined);
  assert.equal(await new ResultArchive(root, "a", join(root, "different")).read(first.id, signal), undefined);
  const second = await put(a, "abcde12345");
  assert.equal(await a.read(first.id, signal), undefined);
  const third = await put(b, "abcdefghi");
  const fileFor = (r: ResultRef) => join(dir, readdirSync(dir).find(f => f.includes(r.id))!);
  utimesSync(fileFor(second), new Date(0), new Date());
  await put(b, "abcde");
  assert.equal(await a.read(second.id, signal), undefined);
  utimesSync(fileFor(third), new Date(), new Date(0));
  assert.equal(await b.read(third.id, signal), undefined);
  const late = b.capture(0);
  await late.write("task");
  await b.clear();
  assert.equal(await late.finish(), undefined);
  assert.deepEqual(readdirSync(dir), []);
});

test("oversized lines fail closed, mark partial output, and keep the other stream usable", async t => {
  const { root } = fixture(t);
  const archive = new ResultArchive(root, "large", root);
  const sink = archive.capture();
  const line = "TOKEN=\"secret-prefix" + "x".repeat(10 * 1024 * 1024) + "\nsecret-tail\"\n";
  let preview = "";
  await capturePipe(Readable.from([Buffer.from("start\n" + line)], { objectMode: false }),
    false, chunk => { preview += chunk.toString(); }, sink);
  await capturePipe(Readable.from([Buffer.from("still here\n")], { objectMode: false }), true, () => {}, sink);
  const ref = await sink.finish();
  assert.ok(ref?.partial);
  const body = (await archive.read(ref.id, signal))!.text;
  assert.match(body, /start\n\[oversized output line/);
  assert.match(body, /\[stderr\] still here/);
  assert.doesNotMatch(body + preview, /secret-prefix|secret-tail/);
});

test("clearing invalidates lookups immediately and a fresh capture can follow without waiting", async t => {
  const { root } = fixture(t);
  const archive = new ResultArchive(root, "clear", root);
  const first = archive.capture(0);
  await first.write("old");
  const ref = (await first.finish())!;
  const clearing = archive.clear();
  const read = archive.read(ref.id, signal);
  const next = archive.capture(0);
  await next.write("fresh");
  const fresh = (await next.finish())!;
  await clearing;
  assert.equal(await read, undefined);
  assert.equal((await archive.read(fresh.id, signal))?.text, "fresh");
  assert.equal(await archive.read(fresh.id, AbortSignal.abort()), undefined);
});

test("bounded lookup supports continuation, literal search and rejects links", async t => {
  const { root, dir } = fixture(t);
  const archive = new ResultArchive(root, "x", root);
  const results = new ResultAccess(archive);
  const sink = results.capture(0);
  await sink.write("x".repeat(24000) + "final.*literal");
  const id = (await sink.finish())!.id;
  const ctx: ToolContext = { results, cwd: root, workspaceRoot: root, depth: 0, logger, signal,
    sandbox: { workspaceRoot: root, mode: "workspace-write" } };
  const get = (extra = {}) => ReadToolResult.call(lookup(id, extra).input, ctx);
  const first = await get();
  assert.ok(first.content.length <= 8000);
  assert.match(first.content, /continue with offset=1, column=/);
  assert.match((await get({ column: 24001 })).content, /final\.\*literal/);
  assert.match((await get({ pattern: ".*" })).content, /final\.\*literal/);
  for (let i = 0; i < 10; i++) await get({ column: 24001 });
  assert.match((await get()).content, /budget exhausted/);
  linkSync(join(dir, readdirSync(dir)[0]), join(root, "alias.log"));
  assert.equal(await archive.read(id, signal), undefined);
});

test("cache I/O failure does not convert a successful tool into a failed mutation", async t => {
  const { root, dir } = fixture(t);
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(dir, "unavailable");
  const s = await session(root, [{toolCalls:[{name:"LongWrite",input:{}}]}, done]);
  s.setExtensionTools([{ name: "LongWrite", description: "write", isConcurrencySafe: () => false,
    isReadOnly: false, inputSchema: {type:"object"}, async call() { return { content: "ok".repeat(40000) }; } }]);
  const [result] = await send(s);
  assert.ok(!result.isError);
  assert.match(result.content, /could not be saved/);
  assert.equal(refOf(result.content), undefined);
});

test("failed extension results honor lookup permissions, hooks and existing diagnostics", async t => {
  const { root } = fixture(t);
  const padding = "progress\n".repeat(3000);
  for (const mode of ["missing", "success", "present", "deny", "ask", "hook", "unavailable"]) {
    const s = await session(root, [{ toolCalls: [{ name: "Compile", input: {} }] }, done], undefined, true);
    s.setExtensionTools([{ name: "Compile", description: "build", inputSchema: { type: "object" },
      isReadOnly: true, isConcurrencySafe: () => true, async call() {
        const end = mode === "present" ? "src/main.ts(3,1): error TS2322: invalid assignment" : "Build failed.";
        return { content: padding + "ModuleNotFoundError: No module named 'missing_lib' api_key=private-content\n" +
          padding + end, isError: mode !== "success" };
      } }]);
    if (mode === "deny" || mode === "ask") s.rules[mode].push(parseRule("ReadToolResult", mode)!);
    if (mode === "hook") s.hooks.PreToolUse = [{ matcher: "ReadToolResult", handler: () => ({ decision: "deny" }) }];
    if (mode === "unavailable") s.tools = s.tools.filter(tool => tool.name !== "ReadToolResult");
    const [answer] = await send(s);
    assert.ok(refOf(answer.content), mode);
    assert.equal(answer.isError, mode !== "success");
    assert.equal(answer.content.includes("missing_lib"), mode === "missing", mode);
    assert.doesNotMatch(answer.content, /private-content/);
    if (mode === "missing") assert.match(answer.content, /3001\tModuleNotFoundError:.*\[REDACTED\]/);
  }
});

test("automatic scan only uses authentic current-task references, checks revocation and leaves manual budget intact", async t => {
  const { root } = fixture(t);
  const archive = new ResultArchive(root, "diag", root);
  const results = new ResultAccess(archive);
  const other = new ResultAccess(archive);
  const put = async () => {
    const sink = results.capture(0);
    await sink.write(".".repeat(65534) + "\n中文诊断\nModuleNotFoundError: missing package");
    return (await sink.finish())!;
  };
  const ref = await put();
  const run = (item: ResultRef, permit = () => true) => results.supplement(item, "Build failed.", signal, permit, 1000);
  assert.equal(await run({ ...ref }), "");
  assert.equal(await other.supplement(ref, "", signal, () => true, 1000), "");
  assert.equal(await results.supplement(ref, "", AbortSignal.abort(), () => true, 1000), "");
  assert.equal(await run(ref, () => false), "");
  assert.equal(await results.supplement(ref, "TypeError: undefined", signal, () => true, 1000), "");
  assert.match(await run(ref), /3\tModuleNotFoundError/);
  assert.equal(await run(ref), "");
  let checks = 0;
  assert.equal(await run(await put(), () => ++checks === 1), "");
  assert.equal(checks, 2);
  assert.match(await run(await put()), /missing package/);
  assert.match(await run(await put()), /missing package/);
  assert.equal(await run(await put()), "");
  const ctx: ToolContext = { results, cwd: root, workspaceRoot: root, depth: 0, logger, signal,
    sandbox: { workspaceRoot: root, mode: "workspace-write" } };
  for (let i = 0; i < 12; i++) assert.match((await results.read({ result_id: ref.id, offset: 2 }, ctx)).content, /中文诊断/);
  await archive.clear();
  assert.equal(await archive.scan(ref.id, signal, () => true), undefined);
});

for (const background of [false, true]) {
  test("real TypeScript failure in the omitted middle reaches the model without replay, background=" + background, async t => {
    const { root, dir } = fixture(t);
    const compiler = createRequire(import.meta.url).resolve("typescript");
    writeFileSync(join(root, "src.ts"), "export const start = () => missingDependencyForBuild();");
    writeFileSync(join(root, "build.cjs"), [
      'require("node:fs").appendFileSync("runs.txt", "x");',
      'const progress = "checking project module abcdefghijklmnop\\n".repeat(9000);',
      'const ts = require(' + JSON.stringify(compiler) + ');',
      'const program = ts.createProgram(["src.ts"], { noEmit: true, skipLibCheck: true });',
      'const errors = ts.getPreEmitDiagnostics(program);',
      'const report = ts.formatDiagnostics(errors, { ...ts.sys, getCanonicalFileName: s => s, getNewLine: () => "\\n" });',
      'process.stdout.write(progress + report + progress + "Build failed.\\n");',
      'process.exitCode = errors.length ? 1 : 0;',
    ].join("\n"));
    const s = await session(root, [
      { toolCalls: [{ name: "Bash", input: { command: "node build.cjs", run_in_background: background } }] },
      ...(background ? [{ toolCalls: [{ name: "JobOutput", input: { job_id: "job_1", wait_ms: 15000 } }] }] : []),
      done,
    ], undefined, true);
    t.after(() => s.jobs.killAll());
    const events = await send(s);
    const preview = events.at(-1)!.content;
    assert.match(preview, /exit_code=1/);
    assert.ok(refOf(preview), preview.slice(-400));
    assert.match(preview, /9001\tsrc.ts\(1,\d+\): error TS2304: Cannot find name 'missingDependencyForBuild'/);
    assert.equal(preview.match(/TS2304/g)?.length, 1);
    assert.match(preview, /\[ReadToolResult .+\]$/);
    const requests = (s.provider as MockProvider).requests;
    assert.equal(requests.length, background ? 3 : 2);
    assert.match(JSON.stringify(requests.at(-1)!.messages), /missingDependencyForBuild/);
    assert.match(JSON.stringify(projectModelHistory(s.messages, { overflow: true })), /missingDependencyForBuild/);
    assert.equal(readFileSync(join(root, "runs.txt"), "utf8"), "x");
    const stored = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
    assert.equal(stored.match(/TS2304/g)?.length, 1);
    t.diagnostic("stored=" + stored.length + " preview=" + preview.length + " requests=" + requests.length);
  });
}

for (const background of [false, true]) {
  test("real " + (background ? "background" : "foreground") + " command: recover a discarded middle line without rerunning", async t => {
    const { root, dir } = fixture(t);
    writeFileSync(join(root, "build.cjs"), [
      'require("node:fs").appendFileSync("runs.txt","x");',
      'process.stdout.write("building module abcdefghijklmnop\\n".repeat(12000));',
      'process.stdout.write("before\\nNEEDLE_TS missing dependency\\nafter\\napi_key=hidden-credential\\n");',
      'process.stdout.write("building module abcdefghijklmnop\\n".repeat(12000));',
      'process.stderr.write("diagnostic on stderr\\n");',
    ].join("\n"));
    const find = lookup("", {pattern:"NEEDLE_TS",context:1});
    const s = await session(root, [
      { toolCalls: [{name:"Bash",input:{command:"node build.cjs",run_in_background:background}}] },
      ...(background ? [{toolCalls:[{name:"JobOutput",input:{job_id:"job_1",wait_ms:15000}}]}] : []),
      {toolCalls:[find]}, done,
    ], undefined, true);
    t.after(() => s.jobs.killAll());
    const results = await send(s, r => {
      const id = refOf(r.content);
      if (id) find.input.result_id = id;
    });
    const summary = results.at(-2)!, page = results.at(-1)!;
    assert.ok(find.input.result_id, summary.content.slice(0, 300));
    assert.doesNotMatch(summary.content, /NEEDLE_TS/);
    assert.match(page.content, /before\n\d+\tNEEDLE_TS missing dependency\n\d+\tafter/);
    assert.equal(readFileSync(join(root, "runs.txt"), "utf8"), "x");
    assert.ok(existsSync(dir));
    const full = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
    assert.match(full, /\[stderr\] diagnostic on stderr/);
    assert.doesNotMatch(full, /hidden-credential/);
    t.diagnostic("stored=" + full.length + " preview=" + summary.content.length + " lookup=" + page.content.length);
  });
}
