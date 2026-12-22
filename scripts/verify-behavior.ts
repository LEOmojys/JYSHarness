/** 先用 verify-review.ts --prepare/--live/--compare --behavior-set 生成同批基线。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSettings } from "../src/core/config.ts";
import { parseReview, reviewCandidate, verifiedCandidate } from "../src/core/conflictReview.ts";
import { probeBehavior } from "../src/core/reviewBehavior.ts";
import { getText, type Usage } from "../src/core/types.ts";
import { createProvider, type ModelProvider } from "../src/providers/index.ts";
import { contract } from "./behavior-probes.ts";
import { axiosSource, git, stageSample, type Sample } from "./review-cases.ts";

const dir = "bench/reports/conflict-review-behavior/";
const mode = process.argv[2];
assert.ok(["--check", "--live", "--compare"].includes(mode));
const read = (name: string) => JSON.parse(readFileSync(dir + name + ".json", "utf8"));
const samples: Sample[] = read("cases");
const baseline = read("comparison");
const api = read("results");
assert.deepEqual(baseline.missing, []);
assert.equal(samples.length, 30);
assert.equal(new Set(samples.map(s => s.id)).size, 30);
const prior: Sample[] = ["", "-ast", "-validation", "-extended"].flatMap(suffix =>
  JSON.parse(readFileSync("bench/reports/conflict-review" + suffix + "/cases.json", "utf8")));
const old = new Set(prior.map(s => s.source));
assert.equal(new Set(samples.filter(s => !old.has(s.source)).map(s => s.source)).size, 5);
const provider = mode === "--live" ? createProvider(loadSettings(process.cwd())).provider : undefined;
if (provider) {
  assert.notEqual(provider.id, "mock");
  assert.equal(provider.id, api.provider);
  assert.equal(provider.model, api.model);
}

// Python 包的依赖可接受范围是单独的诊断，既不运行 setup.py，也不授权它解除拦截。
function dependencies(s: Sample) {
  const code = `import ast, sys, json
from packaging.requirements import Requirement
data = json.load(sys.stdin)
out = {}
for key in ['base','ours','theirs','candidate']:
    values = [n.value for n in ast.walk(ast.parse(data[key])) if isinstance(n,ast.keyword) and n.arg=='install_requires']
    assert len(values)==1
    reqs = {r.name:r.specifier for r in map(Requirement,ast.literal_eval(values[0]))}
    out[key] = {n+'@'+v:v in reqs[n] for n,v in [('Werkzeug','0.7'),('Werkzeug','0.14'),('Werkzeug','1.0'),('Jinja2','2.4'),('click','2.0'),('itsdangerous','0.21')]}
print(json.dumps(out))`;
  return JSON.parse(execFileSync("python", ["-I", "-c", code], { input: JSON.stringify(s.file), encoding:"utf8", timeout:5000 }));
}

type Attempt = { response: string; stop: string; usage?: Usage; tools: boolean; limit: number };
const root = mkdtempSync(path.join(tmpdir(), "jys-behavior-"));
async function replay(sample: Sample) {
  const f = sample.file;
  const sha = sample.source.split("/").at(-1)!;
  const related = sample.id.startsWith("4e7ca3de/") ? ["lib/helpers/settle.js", "lib/defaults.js"].map(path =>
    ({path, candidate:axiosSource(sha, path, mode === "--compare")})) : [];
  git(root, ["read-tree","--empty"]);
  const stages = stageSample(root, f, related);
  const python = f.path === "setup.py";
  const specs = python ? undefined : [contract(sample)];
  const diagnostic = specs ? await probeBehavior([f], specs, related) : dependencies(sample);
  let input;
  try {
    input = await verifiedCandidate(root, stages, related.map(r => r.path), specs);
  } catch (e) {
    if (!(e instanceof Error) || !/行为断言未通过|请人工确认双方需求/.test(e.message)) throw e;
    return { local: e.message, diagnostic, issue: undefined };
  }
  assert.deepEqual(input.files,[f]);
  assert.deepEqual(input.related,related);
  if (mode === "--check") return { local: undefined, diagnostic, issue: undefined };
  const name = sample.id.replaceAll("/", "-") + (input.related.length ? "-cross" : "");
  const request = { input, model:api.model, provider:api.provider };
  const attempts: Attempt[] = [];
  if (!existsSync(dir + name + ".json")) {
    assert.ok(provider, "缺少答复 " + name);
    const recorder: ModelProvider = {
      id:provider.id,model:provider.model,
      async *stream(req) {
        for await (const ev of provider!.stream(req)) {
          if (ev.type === "done") attempts.push({response:getText(ev.message.content),stop:ev.message.stopReason,limit:req.maxTokens,
            usage:ev.message.usage,tools:ev.message.content.some(b=>b.type==="tool_use")});
          yield ev;
        }
      },
    };
    const issue = await reviewCandidate(recorder, input.files, "ast", [], input.related, input.behavior);
    assert.ok(attempts.length);
    writeFileSync(dir + name + ".json", JSON.stringify({ ...request, attempts, issue },null,2)+"\n",{flag:"wx"});
  }
  const saved = read(name);
  assert.deepEqual(saved.input, input);
  assert.equal(saved.model, api.model);
  assert.equal(saved.provider, api.provider);
  const last: Attempt = saved.attempts.at(-1);
  const issue = last.stop === "end_turn" && !last.tools ?
    parseReview(last.response,input.files,"ast",[],input.related,input.behavior) : "审查没有完整结束，请人工复核";
  assert.equal(issue,saved.issue);
  return { local:undefined, diagnostic, issue };
}
try {
  git(root,["init","-q"]);
  const rows: (Awaited<ReturnType<typeof replay>> & {
    group: string; id: string; source: string; expected: string; before: string; after: string;
  })[] = [];
  for (const s of samples) {
    const group = old.has(s.source) ? "历史争议组" : "新提交";
    if (old.has(s.source)) assert.deepEqual(prior.find(p=>p.id===s.id)?.file,s.file);
    const base = baseline.decisions.filter((r: Sample)=>r.id===s.id);
    assert.equal(base.length,1);
    assert.equal(base[0].expected,s.expected);
    const result = await replay(s);
    const after = result.local || result.issue ? "manual" : mode === "--check" ? "review" : "pass";
    rows.push({ group,id:s.id,source:s.source,expected:s.expected,before:base[0].after,after,...result });
    console.log(s.id,base[0].after,after,(result.local??result.issue??"").slice(0,85));
  }
  const metrics = ["历史争议组","新提交","合计"].flatMap(group => {
    const all = rows.filter(r => group==="合计"||r.group===group);
    assert.equal(all.length, group==="合计"?30:group==="新提交"?10:20);
    return (["before","after"] as const).map(stage=>({group,stage,n:all.length,
      correct:all.filter(r=>r[stage]===r.expected).length,
      held:all.filter(r=>r.expected==="pass"&&r[stage]==="manual").length,
      missed:all.filter(r=>r.expected==="manual"&&r[stage]==="pass").length}));
  });
  // 混合回放单列。只替换相同 ID 的 20 项，禁止将新增提交并入原 92 项。
  const archive = "bench/reports/conflict-review/cohorts.json";
  let fixed;
  if (mode !== "--check" && existsSync(archive)) {
    type Archived = { id: string; source: string; expected: string; after: string };
    const history: Archived[] = JSON.parse(readFileSync(archive,"utf8")).decisions;
    assert.equal(new Set(history.map(h=>h.id)).size,92);
    assert.equal(history.length,92);
    const replacements = rows.filter(r=>r.group==="历史争议组");
    const combined = history.map(h=>{
      const row = replacements.find(r=>r.id===h.id);
      if (!row) return h;
      assert.equal(h.source,row.source);
      assert.equal(h.expected,row.expected);
      return row;
    });
    assert.equal(combined.filter(r=>"before" in r && "group" in r && r.group==="历史争议组").length,20);
    fixed = [history,combined].map((set,index)=>({
      fresh:index?20:0,n:set.length,correct:set.filter(r=>r.expected===r.after).length,
      held:set.filter(r=>r.expected==="pass" && r.after==="manual").length,
      missed:set.filter(r=>r.expected==="manual" && r.after==="pass").length,
    }));
    console.table(fixed);
  }
  if (mode !== "--check") console.table(metrics);
  writeFileSync(dir+(mode==="--check"?"diagnostics":"paired-final")+".json",JSON.stringify({rows,metrics,fixed},null,2)+"\n");
} finally { rmSync(root,{recursive:true,force:true}); }
