import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { digest, sourceKey, reviewCache } from "../src/core/reviewCache.ts";
import { generateBehavior } from "../src/core/generateBehavior.ts";
import { MockProvider } from "../src/providers/mock.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "review-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  mkdirSync(path.join(root, ".git"));
  const dir = path.join(root, ".git", "jys-review-cache");
  const row = () => path.join(dir, readdirSync(dir)[0]);
  return { root, row };
}

test("draft fingerprint skips ordinary trivia, preserves ASI, directives, literals and operation order", () => {
  const key = (code: string) => sourceKey("lib.cjs", code);
  assert.equal(key("x=1;"), key("// note\n  x = /* test */ 1;  \n"));
  assert.equal(key("function f(){return 1}"), key("function f() { return 1; }"));
  for (const [a,b] of [
    ["function f(){return 1}", "function f(){return\n1}"],
    ["x=1;", "// @ts-ignore\nx=1;"],
    ["x=1;", "x=1; /* istanbul ignore next */"],
    ["x=1;", "x=2;"], ["x==1", "x===1"], ["a();b()", "b();a()"], ["if(x);f()", "if(x)f()"],
    ["f('a b')", "f('ab')"], ["x(", "x( "],
  ]) assert.notEqual(key(a), key(b));
  assert.notEqual(sourceKey("setup.py", "x=1"), sourceKey("setup.py", "x = 1"));
});

test("cache ignores corrupt, oversized, stale and incompatible entries", t => {
  const { root, row } = fixture(t);
  const cache = reviewCache(root, "exact", { verify: "first" });
  const entry = cache.entry("review", "input")!;
  entry.write("original");
  assert.equal(entry.read(), "original");
  assert.equal(cache.entry("review", "different")?.read(), undefined);
  assert.equal(reviewCache(root, "exact", {verify:"second"}).entry("review","input")?.read(), undefined);
  assert.equal(reviewCache(root, "checks", {verify:"first"}).entry("review","input"), undefined);
  const saved = JSON.parse(readFileSync(row(), "utf8"));
  writeFileSync(row(), JSON.stringify({ ...saved, value: "modified" }));
  assert.equal(entry.read(), undefined);
  saved.created -= 86400000;
  saved.checksum = digest([saved.key, saved.created, saved.value]);
  writeFileSync(row(), JSON.stringify(saved));
  assert.equal(entry.read(), undefined);
  writeFileSync(row(), "{");
  entry.write("x".repeat(131072));
  assert.equal(entry.read(), undefined);
});

test("recalibration misses on observed drift, changed requirements, source operations or model", async t => {
  const { root, row } = fixture(t);
  const cache = reviewCache(root, "checks", {});
  const file = { path: "f.js", base: "module.exports=x=>x", ours: "module.exports=x=>Math.max(0,x)", theirs: "module.exports=x=>Math.min(9,x)" };
  const checks = [-1, 5, 10].map(n => ({ name: String(n), run: "return String(subject(" + n + "))" }));
  const answer = { text: JSON.stringify([{ path: file.path, setup: "", checks }]) };
  const model = new MockProvider(Array(4).fill(answer));
  const first = await generateBehavior(model, [file], [], cache);
  assert.deepEqual(await generateBehavior(model, [{ ...file, ours: "// note\n" + file.ours }], [], cache), first);
  assert.equal(model.requests.length, 1);
  const saved = JSON.parse(readFileSync(row(), "utf8"));
  saved.value = JSON.stringify({ ...JSON.parse(saved.value), observations:"no longer matching" });
  saved.checksum = digest([saved.key, saved.created, saved.value]);
  writeFileSync(row(), JSON.stringify(saved));
  await generateBehavior(model, [file], [], cache);
  await generateBehavior(model, [file], ["new requirement"], cache);
  await generateBehavior(model, [{ ...file, theirs: file.theirs.replace("9", "8") }], [], cache);
  assert.equal(model.requests.length, 4);
  const other = new MockProvider([answer], "new-model");
  await generateBehavior(other, [file], [], cache);
  assert.equal(other.requests.length, 1);
});
