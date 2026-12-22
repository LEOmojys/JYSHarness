/** Live paired regression, restricted to generated files and synthetic conversations. */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getQuickJS } from "quickjs-emscripten";
import { cases, transcript, type Case } from "./context-ab-cases.ts";
import { boundaryChecks } from "./context-ab-replay.ts";
import { contextTokens, deriveCompaction, splitForSummary, SUMMARY_SYSTEM } from "../src/context/compaction.ts";
import { queryLoop } from "../src/core/query.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { createProvider, type ModelProvider } from "../src/providers/index.ts";
import { EditTool, ReadTool } from "../src/tools/fsTools.ts";
import { Logger } from "../src/util/log.ts";
import { getText } from "../src/core/types.ts";

const engine = await getQuickJS();
const fingerprint = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const long = process.argv.includes("--long");
const windowSize = long ? 512_000 : 128_000;
const lowThreshold = long ? deriveCompaction(windowSize).softLimit : 10_000;
const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "jys-context-ab-")));
const logger = new Logger("error");
const model = "deepseek-flash";
const system = "You are implementing a small CommonJS module. Follow the user's final requirements in the conversation. " +
  "Only Read and Edit are available. Use exact relative names. No external dependencies. " +
  "The evaluator runs independently after your final answer. Do not claim to have run tests.";
const worklist = long ? cases.map(task=>({round:1,task,arm:"compact"})) : [1,2].flatMap(round => cases.flatMap((task,i) =>
  ((i + round) % 2 ? ["full","compact"] : ["compact","full"]).map(arm => ({round,task,arm}))));

/** Load each candidate afresh in QuickJS/WASM with no host calls, Node modules or real file access.
 * The model gets neither the test code nor the expected values. */
function evaluate(task: Case, files: Record<string,string>) {
  const failed: string[] = [];
  for (const [name,expr,expected] of task.checks) {
    const vm = engine.newContext();
    try {
      vm.runtime.setMemoryLimit(8 * 1024 * 1024);
      vm.runtime.setMaxStackSize(256 * 1024);
      const until = Date.now() + 400;
      vm.runtime.setInterruptHandler(() => Date.now() > until);
      const program = [
        "(function(){'use strict';",
        "const files=JSON.parse(" + JSON.stringify(JSON.stringify(files)) + "),cache=Object.create(null);",
        "function load(file){file=file.replace(/^\\.\\//,''); if(file in cache)return cache[file];",
        "if(!Object.hasOwn(files,file))throw Error('not in fixture'); const mod={exports:{}};",
        "Function('module','exports','require',files[file])(mod,mod.exports,load);return cache[file]=mod.exports;}",
        "const m=load(" + JSON.stringify(task.main) + ");",
        "const rows=[{id:'x',onHand:6,damaged:1},{id:'z',onHand:3},{id:'y',onHand:4,reserved:2},{id:'a',onHand:4,damaged:1},{id:'b',onHand:5,frozen:true}];",
        "const original=JSON.stringify(rows);",
        "const answer=(" + expr + ");if(typeof answer==='number'&&!Number.isFinite(answer))throw Error('nonfinite');return JSON.stringify(answer);})()",
      ].join("\n");
      const r = vm.evalCode(program, "acceptance.js", {type:"global"});
      if (r.error) { r.error.dispose(); failed.push(name); continue; }
      try {
        assert.equal(vm.typeof(r.value), "string");
        const value = vm.getString(r.value);
        assert(value.length < 1024 && !vm.runtime.hasPendingJob());
        assert.deepEqual(JSON.parse(value), expected);
      } catch { failed.push(name); }
      finally { r.value.dispose(); }
    } finally { vm.dispose(); }
  }
  return failed;
}

const live = process.argv.includes("--live");
const provider = live ? createProvider({providerName:"deepseek", model, settings:{baseUrl:"https://api.deepseek.com/v1"}}).provider : null;
const output = process.argv.find(s=>s.startsWith("--out="))?.slice(6);
const out = path.resolve(output || (long?"docs/context-long-results.json":"docs/context-ab-results.json"));
type Run = Awaited<ReturnType<typeof run>>;
async function run(task: Case, arm: string, round: number, remote: ModelProvider) {
  const messages = transcript(task,long);
  const compact = arm === "compact";
  const cwd = path.join(root, task.id + "-" + arm + round);
  mkdirSync(cwd);
  const names = Object.keys(task.files);
  for (const [name,data] of Object.entries(task.files)) writeFileSync(path.join(cwd,name),data);
  const systemPrompt = system + " Files: " + names.join(", ");
  const inputHash = fingerprint([task.files,systemPrompt,messages]);
  const signal = AbortSignal.timeout(100_000);
  const tools = [ReadTool,EditTool].map(tool => ({
    ...tool,
    validate(input:Record<string,unknown>) {
      if (typeof input.file_path !== "string" || !names.includes(input.file_path)) return "Use exact listed fixture filenames only.";
      return tool.validate?.(input) ?? null;
    },
  }));
  const calls: {kind:string;uncached:number;cached:number;output:number;ms:number}[] = [];
  let summary = "", error = "", reason = "", violations = 0, requests = 0;
  const actions: string[] = [], compression: number[][] = [];
  const derived = deriveCompaction(windowSize);
  const proxy: ModelProvider = {
    id:remote.id, model,
    async *stream(req) {
      if (++requests > 8) throw Error("request cap");
      // Only a fixed prompt, synthetic messages, model output and sandbox file results.
      // Do not forward host project instructions, paths, env or session transcripts.
      assert(req.system === systemPrompt || req.system === SUMMARY_SYSTEM);
      if (long && contextTokens(req.messages)>40_000) throw Error("oversized live request");
      const safe = structuredClone(req.messages);
      for (const m of safe) for (const b of m.content)
        if (b.type === "tool_result") b.content = b.content.replaceAll(cwd + path.sep,"");
      const wire = JSON.stringify(safe);
      if (/[A-Za-z]:\\\\|\/(?:Users|home|tmp|private)\//i.test(wire) || wire.includes(root))
        throw Error("unexpected local path, blocked before request " + requests);
      const handoff = req.system === SUMMARY_SYSTEM;
      const started = Date.now();
      for await (const ev of remote.stream({ ...req, temperature: 0, messages: safe })) {
        if (ev.type === "done") {
          const u = ev.message.usage;
          assert(u && u.inputTokens + (u.cacheReadTokens??0) > 0);
          calls.push({kind:handoff?"summary":"agent",uncached:u.inputTokens,cached:u.cacheReadTokens??0,
            output:u.outputTokens,ms:Date.now()-started});
          if (handoff) summary = getText(ev.message.content);
          for (const b of ev.message.content) if (b.type === "tool_use" &&
            (!["Read","Edit"].includes(b.name) || !names.includes(String(b.input.file_path)))) violations++;
        }
        yield ev;
      }
    },
  };
  const start = Date.now();
  for await (const ev of queryLoop({
    provider:proxy,model,systemPrompt,messages,tools,preloadedToolMap:new Map(tools.map(t=>[t.name,t])),
    logger,sessionId:"ab",maxTurns:6,maxTokens:1800,signal,temperature:0,
    permission:{mode:"acceptEdits",sandboxMode:"workspace-write",workspaceRoot:cwd,rules:emptyRuleSet()},
    toolContext:{workspaceRoot:cwd,cwd,depth:0,signal,logger,sandbox:{mode:"workspace-write",workspaceRoot:cwd}},
    approve:async()=>"deny",contextWindow:windowSize,compaction:{...derived,softLimit:compact?lowThreshold:derived.softLimit},
  })) {
    if (ev.type === "compaction" && ev.applied.some(a=>a.startsWith("summarize"))) compression.push([ev.tokensBefore,ev.tokensAfter]);
    if (ev.type === "tool_end") actions.push(ev.name + (ev.result.isError ? ":error" : ""));
    if (ev.type === "done") { reason=ev.reason; error=ev.error??""; }
  }
  const ms = Date.now()-start;
  if (reason==="model_error" || reason==="aborted" || !calls.length || requests !== calls.length)
    throw Error("incomplete provider data " + reason + " " + error.slice(0,90));
  assert.equal(compression.length>0,compact,"arm did not follow expected compression path");
  assert.equal(calls.filter(c=>c.kind==="summary").length,compression.length);
  const files = Object.fromEntries(names.map(f=>[f,readFileSync(path.join(cwd,f),"utf8")]));
  assert.deepEqual(readdirSync(cwd).sort(), names.sort());
  const failed = evaluate(task,files);
  const passed = !failed.length && reason==="completed" && !violations && actions.includes("Edit");
  return {task:task.id,arm,round,inputHash,passed,checks:task.checks.length,failed,reason,violations,compression,
    ms,actions,calls,tokens:calls.reduce((n,c)=>n+c.uncached+c.cached+c.output,0),files,summary};
}

try {
  for (const task of cases) {
    const m = transcript(task,long), split = splitForSummary(m,12);
    for (const text of task.decisions) assert(split.older.some(msg=>getText(msg.content)===text));
    assert(contextTokens(m)>lowThreshold && contextTokens(m)<windowSize);
    const failed = evaluate(task,task.files);
    assert(failed.length);
    console.log("before",task.id,"estimated",contextTokens(m),"fails",failed.length,"of",task.checks.length);
  }
  if (process.argv.includes("--replay")) {
    const rows = JSON.parse(readFileSync(out,"utf8")).runs as Run[];
    assert.equal(rows.length, worklist.length);
    const totals = new Map<string, {n:number;passed:number;checks:number;failed:number;extra:number;misses:number;calls:number;tools:number;ms:number;tokens:number;uncached:number;cached:number;output:number;summary:number}>();
    for (const [i,{task,arm,round}] of worklist.entries()) {
      const row=rows[i];
      assert.deepEqual([row.task,row.arm,row.round],[task.id,arm,round]);
      assert.equal(row.inputHash, fingerprint([task.files,system+" Files: "+Object.keys(task.files).join(", "),transcript(task,long)]));
      assert.deepEqual(evaluate(task,row.files),row.failed);
      assert.equal(row.passed,!row.failed.length && row.reason==="completed" && !row.violations && row.actions.includes("Edit"));
      assert.equal(row.tokens,row.calls.reduce((n,c)=>n+c.uncached+c.cached+c.output,0));
      const checks=boundaryChecks(task);
      const misses=evaluate({...task,checks},row.files);
      if (misses.length) console.log("additional failures",task.id,arm,round,misses.length,misses.slice(0,2));
      const t=totals.get(arm)??{n:0,passed:0,checks:0,failed:0,extra:0,misses:0,calls:0,tools:0,ms:0,tokens:0,uncached:0,cached:0,output:0,summary:0};
      t.n++; t.passed+=Number(row.passed); t.checks+=row.checks; t.failed+=row.failed.length;
      t.extra+=checks.length; t.misses+=misses.length; t.calls+=row.calls.length; t.tools+=row.actions.length;
      t.ms+=row.ms; t.tokens+=row.tokens;
      for(const c of row.calls) {
        t.uncached+=c.uncached; t.cached+=c.cached; t.output+=c.output;
        if(c.kind==="summary") t.summary+=c.uncached+c.cached+c.output;
      }
      totals.set(arm,t);
    }
    console.table(Object.fromEntries(totals));
    console.log("replayed",rows.length,"candidates");
  }
  if (provider) {
    const runs: Run[] = process.argv.includes("--resume") ? JSON.parse(readFileSync(out,"utf8")).runs : [];
    if (!process.argv.includes("--resume")) writeFileSync(out,JSON.stringify({runs:[]}),{flag:"wx"});
    for (const {task,arm,round} of worklist.slice(runs.length)) {
      const r = await run(task,arm,round,provider);
      runs.push(r);
      console.log(round,task.id,arm,r.passed,r.failed,r.tokens,r.ms+"ms",r.actions,r.compression);
      writeFileSync(out, JSON.stringify({model,windowSize,lowThreshold,temperature:0,runs},null,2)+"\n");
    }
  }
} finally { rmSync(root,{recursive:true,force:true,maxRetries:3}); }
