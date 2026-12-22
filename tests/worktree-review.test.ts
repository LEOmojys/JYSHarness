import assert from "node:assert/strict";
import test from "node:test";
import { parseReview, reviewCandidate, type ReviewFile } from "../src/core/conflictReview.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { syntaxEvidence } from "../src/core/reviewSyntax.ts";
import { spawnSync } from "node:child_process";
import { replayIndex } from "../scripts/review-cases.ts";

const file: ReviewFile = {
  path: "price.ts", base: "return p;",
  ours: "// VIP\nif (vip) p *= .9;\nreturn p;",
  theirs: "if (p >= 100) p -= 20;\nreturn p;",
  candidate: "// VIP\nif (vip) p *= .9;\nif (p >= 100) p -= 20;\nreturn p;",
};
const evidence = { path: file.path, ours: "if (vip) p *= .9;", theirs: "if (p >= 100) p -= 20;" };
const pass = (...files: typeof evidence[]) => JSON.stringify({ verdict: "pass", files });

test("Boolean coercion is equivalent only in a truth test with an unshadowed global", () => {
  const ours = "if (skip || Boolean(item.hidden)) return false;";
  const theirs = "return show(item);";
  const v = { path: "view.js", base: "", ours: "if (skip || item.hidden) return false;", theirs,
    candidate: ours + "\n" + theirs };
  assert.equal(parseReview(pass({ path: v.path, ours, theirs }), [v]), undefined);
  for (const changed of ["const Boolean = () => false;\n" + ours, ours.replace("Boolean", "!Boolean"),
    ours.replace("item.hidden", "item.hidden, sideEffect()"), ours.replace("item.hidden", "...item.hidden"),
    ours.replace("hidden", "visible"), ours.replace("||", "&&")]) {
    assert.ok(!syntaxEvidence({ ...v, candidate: changed + "\n" + theirs })?.ours.original.size);
  }
  assert.ok(!syntaxEvidence({ ...v, ours: "return value;", candidate: "return Boolean(value);" })?.ours.original.size);
});

test("a lower bound is redundant only for the proven nonnegative branch with the same upper bound", () => {
  const line = "return Math.min(LIMIT, n * 1000);";
  const code = "function parse(value: string | null) {\nif (!value) return;\nconst raw = value.trim();\n" +
    "if (/^[0-9]+$/.test(raw)) {\nconst n = Number(raw);\n" + line + "\n}\n}";
  const old = code.replace("n * 1000", "Math.max(0, n * 1000)");
  const v = { path: "duration.ts", base: "", ours: old, theirs: "fallback();", candidate: code };
  const kept = (candidate: string, ours = old) => syntaxEvidence({ ...v, candidate, ours })?.ours.original.has(ours.split("\n")[5]);
  assert.equal(kept(code), true);
  for (const [from, to] of [["[0-9]", "-?[0-9]"], ["const n", "let n"], ["Number(raw)", "Number(other)"],
    ["value.trim()", "value"], ["string | null", "any"], ["1000", "-1000"], ["Math.min", "Math.max"]]) {
    assert.ok(!kept(code.replace(from, to), old.replace(from, to)));
  }
  for (const candidate of [code.replace("LIMIT", "OTHER"), code.replace("1000", "100"), code.replace("const n", "const n2"),
    "const Math = custom;\n" + code, "const Number = parseFloat;\n" + code]) {
    assert.ok(!kept(candidate));
  }
});

test("a setup dependency moved from guarded append needs both the relocation and the exact version update", t => {
  if (spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-S", "--version"]).status !== 0) {
    t.skip("没有可用的独立 Python 解释器");
    return;
  }
  const base = "deps = ['a']\nif ready:\n    deps.append('pkg>=1')\nsetup(install_requires=deps)";
  const ours = base.replace("pkg>=1", "pkg>=2");
  const theirs = "deps = ['a',\n    'pkg>=1',\n]\nsetup(install_requires=deps, name='demo')";
  const candidate = theirs.replace("pkg>=1", "pkg>=2");
  const v = { path: "setup.py", base, ours, theirs, candidate };
  const sample = { id: "move", source: "test", rule: "dependency", expected: "pass" as const, file: v };
  const [good, bad] = replayIndex(add => {
    add({ ...sample });
    add({ ...sample, id: "downgrade", expected: "manual", file: { ...v, candidate: candidate.replace("pkg>=2", "pkg>=0") } });
  }, "ast");
  assert.equal(good.blocked, undefined);
  assert.ok(bad.blocked);
  const matched = (file: ReviewFile) => syntaxEvidence(file)?.ours.original.has("deps.append('pkg>=2')");
  assert.equal(matched(v), true);
  assert.equal(matched({ ...v, ours: theirs, theirs: ours }), false);
  assert.ok(syntaxEvidence({ ...v, ours: theirs, theirs: ours })?.theirs.original.has("deps.append('pkg>=2')"));
  for (const changed of [candidate.replace("pkg>=2", "pkg>=3"), candidate.replace("demo", "other"),
    candidate.replace("install_requires", "extras_require"), candidate.replace("'a'", "'a', 'pkg>=2'")]) {
    assert.ok(!matched({ ...v, candidate: changed }));
  }
  assert.ok(!matched({ ...v, ours: ours.replace("if ready", "if not ready") }));
  assert.ok(!matched({ ...v, theirs: theirs.replace("pkg>=1", "pkg>=0") }));
});

test("staged object fields survive a new comma, but dropping a field still stops the merge", () => {
  const wrap = (fields: string) => "module.exports = {\n" + fields + "\n};\n";
  const ours = "decorated: Symbol('decorated')";
  const theirs = "connections: Symbol('connections')";
  const good = { path: "symbols.js", base: wrap(""), ours: wrap(ours), theirs: wrap(theirs),
    candidate: wrap(ours + ",\n" + theirs) };
  const sample = { id: "symbols", expected: "pass" as const, source: "test", rule: "both fields", file: good };
  assert.ok(replayIndex(add => add({ ...sample }), "text")[0].blocked);
  const [merged, dropped] = replayIndex(add => {
    add({ ...sample });
    add({ ...sample, id: "dropped", expected: "manual", file: { ...good, candidate: wrap("// merged\n" + theirs) } });
  }, "ast");
  assert.equal(merged.blocked, undefined);
  assert.ok(dropped.blocked);
  const reply = pass({ path: good.path, ours: ours + ",", theirs });
  assert.ok(parseReview(reply, [good], "text"));
  assert.equal(parseReview(reply, [good]), undefined);
});

test("review accepts a plain variable compound assignment expanded without changing its guard", () => {
  const ours = "if (vip) p = p * 0.90;";
  const merged = { ...file, candidate: file.candidate.replace(evidence.ours, ours) };
  assert.equal(parseReview(pass({ ...evidence, ours }), [merged]), undefined);
  for (const line of ["if (!vip) p = p * 0.90;", "if (vip) p = p * 0.95;", "if (vip) p = p / 0.90;"]) {
    assert.ok(parseReview(pass({ ...evidence, ours: line }), [{ ...merged, candidate: merged.candidate.replace(ours, line) }]));
  }
});

test("TS numeric separators and strings can change style but not the value", () => {
  const ours = 'const window = 200000;';
  const theirs = 'const label = "model";';
  const source = { ...file, base: "", ours: "const window = 200_000;", theirs: "const label = 'model';", candidate: ours + "\n" + theirs };
  assert.equal(parseReview(pass({ path: file.path, ours, theirs }), [source]), undefined);
  assert.ok(parseReview(pass({ path: file.path, ours: "const window = 200_000;", theirs }), [source]));
});

test("multi-line bindings require the same source, member and alias after reformatting", () => {
  const ours = "const {\n  read,\n  write: save\n} = require('store')";
  const line = "const { read, write: save } = require('store');";
  const v = { path: "io.js", base: "const { read } = require('store')", ours,
    theirs: "flush()", candidate: line + "\nflush();" };
  assert.ok(syntaxEvidence(v)?.ours.original.has("write: save"));
  for (const bad of [line.replace("store", "cache"), line.replace("save", "send"), line.replace(", write: save", "")]) {
    assert.ok(!syntaxEvidence({ ...v, candidate: bad + "\nflush();" })?.ours.original.has("write: save"));
  }
});

test("a rename across a callback migration requires the entire renamed file and both citations", () => {
  const src = (name: string, async: boolean) => [
    "const { " + name + " } = require('errors');",
    async ? "await start();" : "start(() => {",
    "assertThrows(new " + name + "('busy'));",
    async ? "finish();" : "});",
  ].join("\n");
  const v = { path: "client.js", base: src("Old", false), ours: src("New", false),
    theirs: src("Old", true), candidate: src("New", true) };
  const quote = { path: v.path, ours: "assertThrows(new New('busy'));", theirs: "await start();" };
  assert.equal(syntaxEvidence(v)?.theirs.preserved, true);
  assert.equal(syntaxEvidence({ ...v, ours: v.theirs, theirs: v.ours })?.ours.preserved, true);
  assert.equal(parseReview(pass(quote), [v]), undefined);
  assert.ok(parseReview(pass({ ...quote, theirs: "start" }), [v]));
  for (const candidate of [v.candidate.replace("errors", "other"), v.candidate.replace("new New", "new Old"),
    v.candidate.replace("await ", ""), v.candidate.replace(quote.ours, ""), v.candidate.replace("busy", "other")]) {
    assert.ok(!syntaxEvidence({ ...v, candidate })?.theirs.preserved);
  }
  const changed = { ...v, theirs: v.theirs.replace("errors", "other"), candidate: v.candidate.replace("errors", "other") };
  assert.ok(!syntaxEvidence(changed)?.theirs.preserved);
  assert.ok(!syntaxEvidence({ ...v, ours: v.ours + "\nmore();" })?.theirs.preserved);
});

test("only simple setup requirements can vary operator spacing while retaining version and package", t => {
  if (spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-S", "--version"]).status !== 0) {
    t.skip("没有可用的独立 Python 解释器");
    return;
  }
  const setup = (a: string, b: string) => "setup(install_requires=[\n    '" + a + "',\n    '" + b + "',\n])";
  const v = { path: "setup.py", base: setup("foo>=1", "bar>=1"), ours: setup("foo>=2", "bar>=1"),
    theirs: setup("foo >= 1", "bar >= 1"), candidate: setup("foo >= 2", "bar >= 1") };
  const reply = pass({ path: v.path, ours: "'foo >= 2',", theirs: "'bar >= 1'," });
  assert.equal(parseReview(reply, [v]), undefined);
  for (const changed of ["foo >= 1", "foo > 2", "foo >= 2.1", "baz >= 2", "foo >= 2, <3"]) {
    assert.ok(!syntaxEvidence({ ...v, candidate: setup(changed, "bar >= 1") })?.ours.original.has("'foo>=2',"));
  }
  assert.ok(!syntaxEvidence({ ...v, candidate: v.candidate.replace("install_requires", "messages") })?.ours.original.has("'foo>=2',"));
});

test("an independent callee rename and argument addition must both survive in the same field", () => {
  const code = (name: string, args: string) => "const opts = {\n  data: " + name + "(" + args + "),\n};";
  const versions = { path: "data.js", base: code("load", "id"), ours: code("read", "id"),
    theirs: code("load", "id, locale"), candidate: code("read", "id, locale") };
  const ok = syntaxEvidence(versions);
  assert.ok(ok?.ours.original.has("data: read(id),"));
  assert.ok(ok?.theirs.candidate.has("data: read(id, locale),"));
  for (const candidate of [code("read", "id"), code("read", "locale, id"), code("get", "id, locale")]) {
    assert.ok(!syntaxEvidence({ ...versions, candidate })?.theirs.candidate.size);
  }
});

test("syntax matching fails closed on syntax errors, unrelated targets and changed guards", () => {
  const versions = { ...file, base: "", ours: "if (ready) total += fee;", theirs: "flush();" };
  for (const candidate of ["if (!ready) total = total + fee;", "if (ready) other = other + fee;",
    "if (ready) total = total - fee;", "if (ready) total = total + fee; {", "/* if (ready) total += fee; */"]) {
    assert.ok(!syntaxEvidence({ ...versions, candidate })?.ours.original.size);
  }
  assert.equal(syntaxEvidence({ ...file, path: "sample.txt" }), undefined);
});

test("Python AST matches format changes without executing or ignoring enclosing conditions", t => {
  if (spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-S", "--version"]).status !== 0) {
    t.skip("没有可用的独立 Python 解释器");
    return;
  }
  const py = { path: "queue.py", base: "pass", ours: "if ready:\n    emit('ok')", theirs: "n = 1_000",
    candidate: 'if ready:\n    emit("ok")\nn=1000' };
  const result = pass({ path: py.path, ours: 'emit("ok")', theirs: "n=1000" });
  assert.ok(parseReview(result, [py], "text"));
  assert.equal(parseReview(result, [py]), undefined);
  assert.ok(parseReview(result, [{ ...py, candidate: py.candidate.replace("if ready", "if not ready") }]));
});

test("review must cover every file once with distinct, verifiable evidence for each side", () => {
  const other = { ...file, path: "cart.ts" };
  assert.equal(parseReview(pass(evidence, { ...evidence, path: other.path }), [file, other]), undefined);
  assert.ok(parseReview(pass(evidence, evidence), [file, other]));
  assert.ok(parseReview(pass(evidence), [file, other]));
  for (const ours of ["return p;", "// VIP", "p", evidence.theirs, "if (vip) p *= .5;"]) {
    assert.ok(parseReview(pass({ ...evidence, ours }), [file]), ours);
  }
  assert.ok(parseReview(pass({ ...evidence, ours: evidence.theirs, theirs: evidence.ours }), [file]));
  assert.ok(parseReview(pass(evidence), [{ ...file, candidate: file.ours }]));
});

test("an incomplete or tool-calling reviewer cannot approve even with a valid JSON prefix", async () => {
  for (const stopReason of ["tool_use", "max_tokens"] as const) {
    const provider = new MockProvider([{ text: pass(evidence), stopReason }]);
    assert.ok(await reviewCandidate(provider, [file]));
    assert.deepEqual(provider.requests[0].tools, []);
  }
});

test("only an output limit permits one fresh retry with a shared deadline", async () => {
  const truncated = { text: pass(evidence), stopReason: "max_tokens" as const };
  const ok = { text: pass(evidence) };
  const provider = new MockProvider([truncated, ok]);
  assert.equal(await reviewCandidate(provider, [file]), undefined);
  assert.deepEqual(provider.requests.map(req => req.maxTokens), [4096, 8192]);
  const [first, retry] = provider.requests;
  assert.deepEqual(retry.messages, first.messages);
  assert.equal(retry.signal, first.signal);
  const twice = new MockProvider([truncated, truncated, ok]);
  assert.ok(await reviewCandidate(twice, [file]));
  assert.equal(twice.requests.length, 2);
  for (const denied of [{ text: '{"verdict":"manual","reason":"missing"}' }, { text: "broken" },
    { ...truncated, toolCalls: [{ name: "Read", input: {} }] }]) {
    const model = new MockProvider([denied, ok]);
    assert.ok(await reviewCandidate(model, [file]));
    assert.equal(model.requests.length, 1);
  }
});

test("two inline citations must be distinct, complete, unique, same-line AST nodes for their own sides", () => {
  const wrap = (fields: string) => "const settings = {" + fields + "};";
  const ours = "width: 80", theirs = "label: '界面'";
  const v = { path: "config.ts", base: wrap(""), ours: wrap(ours), theirs: wrap(theirs),
    candidate: wrap(ours + ", " + theirs) };
  const reply = pass({ path: v.path, ours, theirs });
  assert.equal(parseReview(reply, [v]), undefined);
  assert.ok(parseReview(reply, [v], "text"));
  for (const pair of [[theirs, ours], [ours, ours], ["80", theirs], [ours, "label"], [v.candidate, theirs]]) {
    assert.ok(parseReview(pass({ path: v.path, ours: pair[0], theirs: pair[1] }), [v]));
  }
  for (const candidate of [wrap(ours + ",\n" + theirs), v.candidate + " // " + ours,
    "/* " + v.candidate + " */", v.candidate.replace("80", "800")]) {
    assert.ok(parseReview(reply, [{ ...v, candidate }]));
  }
  const list = { path: "labels.js", base: "const labels = [];", ours: "const labels = ['left'];",
    theirs: "const labels = ['right'];", candidate: "const labels = ['left', 'right'];" };
  const pair = pass({ path: list.path, ours: "'left'", theirs: "'right'" });
  assert.equal(parseReview(pair, [list]), undefined);
  assert.ok(parseReview(pair, [{ ...list, candidate: list.candidate.replace("labels", "different") }]));
});

test("Python inline requirement citations preserve Unicode offsets, version and quotes", t => {
  if (spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-S", "--version"]).status !== 0) {
    t.skip("没有可用的独立 Python 解释器");
    return;
  }
  const setup = (a: string, b: string) => "setup(name='界面', install_requires=['" + a + "', '" + b + "'])";
  const v = { path: "setup.py", base: setup("x>=1", "y>=1"), ours: setup("x>=2", "y>=1"),
    theirs: setup("x >= 1", "y >= 1"), candidate: setup("x >= 2", "y >= 1") };
  const reply = pass({ path: v.path, ours: "'x >= 2'", theirs: "'y >= 1'" });
  assert.equal(parseReview(reply, [v]), undefined);
  assert.ok(parseReview(reply, [{ ...v, candidate: v.theirs }]));
  assert.ok(parseReview(pass({ path: v.path, ours: "x >= 2", theirs: "y >= 1" }), [v]));
});

test("explicit requirements require one verified quote for each index", () => {
  const check = { path: file.path, index: 1, quote: evidence.ours };
  const next = { path: file.path, index: 2, quote: evidence.theirs };
  const verify = (checks: unknown) => parseReview(JSON.stringify({ verdict: "pass", files: [evidence], checks }),
    [file], "ast", ["VIP discount", "spending threshold"]);
  assert.equal(verify([next, check]), undefined);
  for (const other of [check, null, { ...next, path: "other.ts" }, { ...next, index: 3 },
    { ...next, quote: "// VIP" }, { ...next, quote: "p -= 20" }]) assert.ok(verify([check, other]));
  assert.ok(verify(undefined));
});

test("Python docstring and signature changes combine only with the full expected implementation", t => {
  if (spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-S", "--version"]).status !== 0) {
    t.skip("没有可用的独立 Python 解释器");
    return;
  }
  const fn = (args: string, doc: string) => "def add(" + args + "):\n    " + doc + "\n    return value + 1";
  const v = { path: "maths.py", base: fn("value", "'old'"), ours: fn("\n    value: int,\n", "'old'"),
    theirs: fn("value", "'increment'"), candidate: fn("value: int", "'increment'") };
  const answer = pass({ path: v.path, ours: "def add(value: int):", theirs: "'increment'" });
  assert.equal(parseReview(answer, [v]), undefined);
  for (const candidate of [v.candidate.replace("+ 1", "- 1"), "@changed\n" + v.candidate,
    v.candidate.replace("int", "bool"), v.candidate.replace("'increment'", "'unknown'")]) {
    assert.ok(parseReview(answer, [{ ...v, candidate }]));
  }
  assert.ok(parseReview(answer, [{ ...v, theirs: v.theirs.replace("+ 1", "+ 2") }]));
});
