/** 固定分组汇总已离线复算的判定。仅六个输入完全一致的复测样本可替换原记录。 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import type { Sample } from "./review-cases.ts";

const root = "bench/reports/conflict-review";
type Decision = { id: string; expected: "pass" | "manual"; after: "pass" | "manual"; raw: string;
  localIssue?: string; reviewIssue?: string };
type Row = Decision & { group: string; previous?: string; rechecked: boolean };
const rows = new Map<string, Row>();
const samples = new Map<string, Sample>();
const baseline = process.argv.includes("--baseline");

for (const [suffix, group, count] of [
  ["", "初始组", 28], ["-ast", "原48组", 32], ["-validation", "原48组", 16],
  ["-extended", "扩展组", 16], ["-recheck", "原48组", 6],
] as const) {
  const read = (name: string) => JSON.parse(readFileSync(root + suffix + "/" + name + ".json", "utf8"));
  const inputs: Sample[] = read("cases");
  const decisions = (name: string): Decision[] => {
    const r = read(name);
    assert.deepEqual(r.missing, []);
    assert.equal(r.decisions.length, count);
    assert.equal(new Set(r.decisions.map((d: Decision) => d.id)).size, count);
    return r.decisions;
  };
  assert.equal(inputs.length, count);
  const previous = baseline ? decisions("before-cohort-review") : undefined;
  for (const d of decisions("comparison")) {
    const input = inputs.find(s => s.id === d.id);
    assert.ok(input && input.expected === d.expected);
    const rechecked = suffix === "-recheck";
    if (rechecked) {
      assert.equal(rows.get(d.id)?.group, group);
      assert.deepEqual(input, samples.get(d.id));
    } else {
      assert.ok(!rows.has(d.id), "样本 ID 重复：" + d.id);
      samples.set(d.id, input);
    }
    const old = previous?.find(p => p.id === d.id);
    if (previous) assert.ok(old && old.expected === d.expected && old.raw === d.raw);
    rows.set(d.id, { ...d, group, rechecked, previous: old?.after });
  }
}
const all = [...rows.values()];
const metrics = ["原48组", "初始组", "扩展组", "合计"].map(group => {
  const items = all.filter(d => group === "合计" || d.group === group);
  const good = items.filter(d => d.expected === "pass");
  const defects = items.filter(d => d.expected === "manual");
  const held = good.filter(d => d.after === "manual").length;
  return { group, n: items.length, rechecked: items.filter(d => d.rechecked).length, reference: good.length,
    previousHeld: baseline ? good.filter(d => d.previous === "manual").length : undefined,
    held, rate: (100 * held / good.length).toFixed(2) + "%", defects: defects.length,
    missed: defects.filter(d => d.after === "pass").length, correct: items.filter(d => d.after === d.expected).length };
});
const changes = baseline ? all.filter(d => d.previous !== d.after).map(d => d.id) : [];
console.table(metrics);
if (baseline) console.log("发生变化的候选", changes);
writeFileSync(root + "/cohorts.json", JSON.stringify({ metrics, changes, decisions: all }, null, 2) + "\n");
