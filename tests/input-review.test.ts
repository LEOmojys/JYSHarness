import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { testWorkspace } from "../scripts/testWorkspace.ts";
import { Session } from "../src/core/session.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import type { DelegationReport } from "../src/core/delegationReport.ts";

const suite = testWorkspace("input-review");
let count = 0;
const done = { text: "all checks passed" };
const read = (...files: string[]) => ({ toolCalls: files.map(file_path => ({ name: "Read", input: { file_path } })) });
const write = (file_path: string, content: string) => ({ toolCalls: [{ name: "Write", input: { file_path, content } }] });
const command = (command: string) => ({ toolCalls: [{ name: "Bash", input: { command } }] });
const old = '{"freeAbove":100,"fee":8}';
const updated = '{"freeAbove":129,"fee":12}';
const json = { input: "rates.json", output: "cart.json", before: old, original: old, after: updated };
const code = { input: "api.cjs", output: "cart.cjs", before: "exports.price = 8;", after: "exports.total = 12;",
  original: 'module.exports = () => require("./api.cjs").price;' };
const suiteText = 'const cart = require("./cart.cjs"); require("node:test")("price",()=>require("node:assert/strict").equal(cart(),12));';

async function exercise(f: typeof json, parent: MockTurn[], opts: {
  duringChild?: boolean; duringAnswer?: boolean; duringStop?: boolean; reread?: boolean; max?: number; watch?: boolean;
  setup?: (dir: string) => void; before?: (dir: string, step: number) => void;
} = {}) {
  const root = join(suite, String(count++));
  mkdirSync(root);
  writeFileSync(join(root, f.input), f.before);
  opts.setup?.(root);
  const change = () => writeFileSync(join(root, f.input), f.after);
  const provider = new MockProvider([
    { toolCalls: [{ name: "Agent", input: { prompt: "build", scope: [f.input, f.output], task_id: "client",
      ...(opts.watch ? { watch: [f.input], acceptance_criteria: ["written:" + f.output] } : {}) } }] },
    read(f.input), ...(opts.reread ? [read(f.input)] : []), write(f.output, f.original), done, ...parent, done, done,
  ]);
  const session = new Session({ workspaceRoot: root, provider, model: provider.model, rules: emptyRuleSet(),
    logger: new Logger("error"), approve: async () => "allow",
    hooks: { Stop: [{ handler: () => { if (finished && opts.duringStop) change(); return {}; } }] },
    settings: { permissionMode: "bypassPermissions", sandboxMode: "workspace-write", maxTurns: opts.max ?? 10 } });
  await session.init();
  let finished = false, step = 0, reason = "", error = "", text = "";
  let report: DelegationReport | undefined;
  const stream = provider.stream.bind(provider);
  provider.stream = async function* (req) {
    if (opts.duringChild && provider.requests.length === 2) change();
    if (finished) {
      if (opts.duringAnswer && !step) change();
      opts.before?.(root, step);
      step++;
    }
    yield* stream(req);
  };
  for await (const ev of session.send("go", AbortSignal.timeout(25000), undefined, live => {
    if (live.type === "subagent_end") {
      finished = true;
      if (!opts.duringChild && !opts.duringAnswer && !opts.duringStop) change();
    }
  })) {
    if (ev.type === "done") { reason = ev.reason; error = ev.error ?? ""; }
    if (ev.type === "text_delta") text += ev.text;
    if (ev.type === "tool_end" && ev.name === "Agent") report = ev.result.metadata?.report as DelegationReport;
  }
  assert.ok(report);
  return { root, reason, error, text, step, report, session, provider };
}

test("ignored change cannot be reported as success, even during streaming or at the turn limit", async () => {
  for (const options of [{ duringChild: true }, { duringChild: true, reread: true }, { duringAnswer: true }, { duringStop: true }, {}, { max: 1 }]) {
    const { reason, text, error, step, session, report } = await exercise(json, [], options);
    assert.equal(reason, "review_required");
    assert.match(error, /rates.json.*cart.json/);
    assert.doesNotMatch(text, /all checks passed/);
    assert.doesNotMatch(JSON.stringify((await session.store.load(session.sessionId)).messages.filter(m => m.role === "assistant")), /all checks passed/);
    assert.equal(step, options.max ? 0 : 2);
    if (options.duringChild) assert.equal(report.required_reviews, 1);
  }
});

test("explicit watch keeps completion review after the child has returned", async () => {
  const blocked = await exercise(json, [], { watch: true });
  assert.equal(blocked.reason, "review_required");
  assert.doesNotMatch(blocked.text, /all checks passed/);
  const fixed = await exercise(json, [read(json.input, json.output), write(json.output, updated)], { watch: true });
  assert.equal(fixed.reason, "completed");
  assert.equal(readFileSync(join(fixed.root, json.output), "utf8"), updated);
});

test("stale copies, no-op repairs and old passing tests cannot verify the current values", async () => {
  const check = read(json.input, json.output);
  for (const turns of [[check], [check, write(json.output, '{"fee":8, "freeAbove":100}')],
    [check, write(json.output, '{"fee":8,"freeAbove":129}')], [check, command("node --test --test-isolation=none cart.test.js")]]) {
    const { reason } = await exercise(json, turns, {
      setup: root => writeFileSync(join(root, "cart.test.js"), 'require("node:test")("old",()=>require("node:assert")(200 >= require("./cart.json").freeAbove))'),
    });
    assert.equal(reason, "review_required");
  }
  const fixed = await exercise(json, [check, write(json.output, updated)]);
  assert.equal(fixed.reason, "completed");
  assert.equal(readFileSync(join(fixed.root, json.output), "utf8"), updated);
  const changedAgain = await exercise(json, [check, write(json.output, updated)], {
    before: (dir, n) => { if (n === 2) writeFileSync(join(dir, json.output), old); },
  });
  assert.equal(changedAgain.reason, "review_required");
});

test("reverting the input after a repair cannot leave the newer output accepted", async () => {
  const check = read(json.input, json.output);
  const turns = [check, write(json.output, updated), check];
  const before = (dir: string, n: number) => { if (n === 2) writeFileSync(join(dir, json.input), old); };
  assert.equal((await exercise(json, turns, { before })).reason, "review_required");
  assert.equal((await exercise(json, [...turns, write(json.output, old)], { before })).reason, "completed");
});

test("JSON whitespace, ordinary comments, coincidental names and non-imports do not force edits", async () => {
  for (const fixture of [
    { ...json, after: JSON.stringify(JSON.parse(old), null, 2) },
    { ...code, after: "// docs\n exports.price=8;" },
    { ...code, input: "api.ts", original: 'import {price} from "./api";', after: "// docs\n exports.price=8;" },
    { ...json, original: '{"currency":"CNY"}' },
    { ...code, original: '// require("./api.cjs")\nmodule.exports = 42;' },
    { ...json, original: '{"version":1}', before: '{"version":1}', after: '{"version":2}' },
    { ...json, original: '{"name":"a","version":1}', before: '{"name":"a","version":1}', after: '{"name":"b","version":2}' },
  ]) {
    const result = await exercise(fixture, [read(fixture.input)]);
    assert.equal(result.reason, "completed");
    assert.equal(result.step, 2);
  }
});

test("a changed import requires a relevant foreground test, tied to all three file versions", async () => {
  const check = read(code.input, code.output, "cart.test.cjs");
  const fix = write(code.output, 'module.exports = () => require("./api.cjs").total;');
  const verify = command("node --test --test-isolation=none cart.test.cjs");
  const setup = (root: string) => writeFileSync(join(root, "cart.test.cjs"), suiteText);
  for (const turns of [[check, verify], [check, fix], [check, write(code.output, code.original + " // note")]]) {
    const r = await exercise(code, turns, { setup });
    assert.equal(r.reason, "review_required");
  }
  const completed = await exercise(code, [check, fix, verify], { setup });
  assert.equal(completed.reason, "completed");
  assert.equal(completed.step, 4);
  for (const body of ['require("node:test")("unrelated",()=>{})', 'require("./cart.cjs");',
    'const cart=require("./cart.cjs"); require("node:test")("unrelated",()=>{})',
    'const cart=require("./cart.cjs"); require("node:test").skip("price",()=>cart())']) {
    const unrelated = await exercise(code, [check, fix, verify], {
      setup: dir => writeFileSync(join(dir, "cart.test.cjs"), body),
    });
    assert.equal(unrelated.reason, "review_required");
  }
  for (const file of [code.input, code.output, "cart.test.cjs"]) {
    const changed = await exercise(code, [check, fix, verify], {
      setup, before: (dir, n) => { if (n === 3) writeFileSync(join(dir, file), "changed"); },
    });
    assert.equal(changed.reason, "review_required");
  }
});
