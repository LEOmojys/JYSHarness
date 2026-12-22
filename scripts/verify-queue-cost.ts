/** Real, billable paired comparison. No project working tree, model text or credentials are saved in the report. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { cases, prefix, tasks } from "./auto-review-inputs.ts";
import { resolveConflictsWithAgent } from "../src/cli/worktreeResolve.ts";
import { loadSettings } from "../src/core/config.ts";
import { resolveApiKey } from "../src/core/configStore.ts";
import { runMergeQueue } from "../src/core/mergeQueue.ts";
import { withMergeQueue } from "../src/core/worktreeOps.ts";
import { ensureExcludedOnce } from "../src/core/worktrees.ts";

const [flag, id, outcome, order] = process.argv.slice(2);
assert.ok(flag === "--live" && ["fail","pass"].includes(outcome) && ["before","after"].includes(order),
  "Billable: node scripts/verify-queue-cost.ts --live <public case id> <pass|fail> <before|after>");
const sample = cases.find(c => prefix(c) === id)!;
assert.ok(sample && /^https:\/\/github.com\/(axios\/axios|fastify\/fastify|pallets\/flask|pytest-dev\/pytest)\/commit\/[a-f0-9]{40}$/.test(sample.source));
const f = sample.file;
assert.ok(f.base && /^(?:lib\/(?:[a-zA-Z]+\/)*[a-zA-Z]+\.js|setup\.py)$/.test(f.path));
const model = "deepseek-flash";
const git = (cwd:string, ...args:string[]) => execFileSync("git", args, {cwd, encoding:"utf8",stdio:"pipe",timeout:30000});
const nativeFetch = globalThis.fetch;
const reportDir = "bench/reports/queue-cost/";
mkdirSync(reportDir, {recursive:true});
const file = reportDir + [id,outcome,order,Date.now()].join("-") + ".json";
const settings = loadSettings(tmpdir()).settings;
assert.equal(settings.provider,"deepseek");
assert.equal(settings.model, model);
assert.equal(new URL(settings.baseUrl || "https://api.deepseek.com").origin,"https://api.deepseek.com");
const {key} = resolveApiKey("deepseek",settings.apiKeyEnv);
assert.ok(key);
async function balance() {
  const res = await nativeFetch("https://api.deepseek.com/user/balance",{
    headers:{Authorization:"Bearer " + key},signal:AbortSignal.timeout(20000),redirect:"error",
  });
  assert.ok(res.ok,"balance HTTP " + res.status);
  const data = await res.json();
  const item = data.balance_infos.find((x:{currency:string})=>x.currency==="CNY");
  assert.ok(item);
  return Math.round(Number(item.total_balance)*100);
}

// Only remove the wait before the resolver, in memory, without adding a production bypass.
async function eager(): Promise<typeof runMergeQueue> {
  const url = new URL("../src/core/mergeQueue.ts",import.meta.url);
  const source = readFileSync(url,"utf8");
  const wait = "await Promise.all(pending.map(item => item.done));";
  assert.equal(source.split(wait).length,3);
  const code = stripTypeScriptTypes(source.replace(wait,""))
    .replace(/from "(\.\/[^"]+)"/g,(_,p)=>'from "'+new URL(p,url).href+'"');
  const module = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  return module.runMergeQueue;
}

const queue = order === "before" ? await eager() : runMergeQueue;
const requests: {phase:string; at:string; status:number; fingerprint:string; model?:string; trace?:string;
  hit?:number; miss?:number; output?:number; total?:number; reasoning?:number; cost?:number}[] = [];
const report = { id, source:sample.source, outcome, order, model, started:new Date().toISOString(), requests,
  resolved:0, resolverPassed:false, published:false, failure:"", cleaned:false, balanceCents:null as number|null };
const save = () => writeFileSync(file,JSON.stringify(report,null,2));
const observations:Promise<void>[] = [];
const scratch = mkdtempSync(path.join(tmpdir(),"jys-cost-"));
const root = path.join(scratch,"repo");
const fixture = path.join(scratch,"validation");
const run=(...args:string[])=>git(root,...args).trim();
function write(dir:string, name:string, value:string) {
  const dest=path.join(dir,name);
  mkdirSync(path.dirname(dest),{recursive:true});
  writeFileSync(dest,value);
}
function commit(text:string, name:string) {
  write(root,f.path,text);
  run("add",f.path);
  run("commit","-qm",name);
}
try {
  const fix="d6f8aea773c79f1fb6ca6af25ecc51dc06b8ff93";
  write(fixture,"package.json",'{"type":"module"}');
  for(const name of ["src/core/worktrees.ts","src/core/worktreeOps.ts","tests/worktree-core.test.ts"]) {
    const rev = name.endsWith("/worktrees.ts") && outcome==="fail" ? fix+"^" : fix;
    write(fixture,name,git(process.cwd(),"show",rev+":"+name));
  }
  // The historical regression suite runs outside the agent's checkout. No generated code runs on the host.
  write(fixture,"verify.cjs",[
    "const cp=require('node:child_process')",
    "const opts={cwd:__dirname,stdio:'inherit',env:{...process.env,TEMP:__dirname,TMP:__dirname,TMPDIR:__dirname}}",
    "cp.execFileSync('git',['diff','--cached','--check'],{stdio:'inherit'})",
    "cp.execFileSync(process.execPath,['--test','tests/worktree-core.test.ts'],opts)",
  ].join("\n"));
  mkdirSync(root);
  run("init","-q","-b","main");
  run("config","user.name","queue-cost");
  run("config","user.email","test@example.com");
  run("config","core.autocrlf","false");
  commit(f.base,"base");
  run("checkout","-qb","upstream");
  commit(f.ours,"ours");
  run("checkout","-qb","incoming","main");
  commit(f.theirs,"theirs");
  run("checkout","-q","main");
  await ensureExcludedOnce(root);
  const branches=["upstream","incoming"];
  const revisions=new Map(["main",...branches].map(b=>[b,run("rev-parse",b)]));
  const verify='node "' + path.join(fixture,"verify.cjs") + '"';
  const before=await balance();
  assert.ok(before>0);
  globalThis.fetch=async (input,init) => {
    const url=new URL(String(input));
    assert.ok(url.origin==="https://api.deepseek.com" && /^\/(v1\/)?chat\/completions$/.test(url.pathname));
    const body=String(init?.body);
    const req=JSON.parse(body);
    assert.ok(req.model===model && req.stream && requests.length<12 && body.length<120000 && !body.includes(key!));
    const phase=req.tools.length ? "agent" : req.messages[0].content.includes("只输出 JSON 数组") ? "generate" : "review";
    const row: typeof requests[number] = { phase,at:new Date().toISOString(), status:0,
      fingerprint:createHash("sha256").update(body).digest("hex").slice(0,16) };
    requests.push(row);
    save();
    const response=await nativeFetch(input,{...init,redirect:"error",signal:AbortSignal.any([AbortSignal.timeout(180000),...(init?.signal?[init.signal]:[])])});
    row.status=response.status;
    save();
    if(response.ok) observations.push(response.clone().text().then(text=>{
      for(const line of text.split(/\r?\n/)) {
        if(!line.startsWith("data:") || !line.includes('"usage"')) continue;
        const x=JSON.parse(line.slice(5));
        if(!x.usage) continue;
        const u=x.usage;
        row.model=x.model;
        row.trace=createHash("sha256").update(x.id).digest("hex").slice(0,16);
        row.hit=u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
        row.miss=u.prompt_cache_miss_tokens ?? (u.prompt_tokens-row.hit!);
        row.output=u.completion_tokens;
        row.total=u.total_tokens;
        row.reasoning=u.completion_tokens_details?.reasoning_tokens;
        if (typeof u.cost === "number") row.cost=u.cost;
        save();
        console.log(phase,row.total,row.model);
      }
    }).catch(()=>{console.error("incomplete usage");}));
    return response;
  };
  save();
  console.log("report",file);
  try {
    const result = await withMergeQueue(root,()=>queue(root,{
      into:"main",branches,revisions,jobs:2,force:true,verify,validateInputs(){},
      async resolve(dir,branch) {
        report.resolved++;
        const r=await resolveConflictsWithAgent(dir,branch,{mainRoot:root, verify, autoBehavior:true,
          maxRepairs:1, maxTurns:6, requirements:tasks[id]});
        report.resolverPassed=r.ok;
        if(!r.ok) console.log("resolver declined",r.detail?.slice(0,70));
        return r;
      },
    }));
    assert.ok(result.ok);
  } catch(err) {
    const msg=String(err);
    report.failure=msg.includes("合并 upstream 验证失败")?"upstream":"resolver or queue";
    console.log(report.failure, msg.slice(0,100));
  } finally {
    globalThis.fetch=nativeFetch;
    await Promise.all(observations);
    report.published=run("rev-parse","HEAD")!==revisions.get("main");
    save();
    if(requests.length) await sleep(7000);
    report.balanceCents=before-await balance();
    save();
  }
  assert.equal(run("worktree","list","--porcelain").match(/^worktree /gm)?.length,1);
  assert.equal(run("status","--porcelain"),"");
  if(outcome==="fail") {
    assert.equal(report.failure,"upstream");
    assert.ok(!report.published);
    if(order==="after") assert.equal(requests.length,0);
  }
  if(order==="before" || outcome==="pass") assert.ok(requests.length>0);
  for(const r of requests) assert.ok(r.status === 200 && r.total && r.hit! + r.miss! + r.output! === r.total);
  console.log("usage",requests.length,requests.reduce((sum,r)=>sum+r.total!,0),"balance delta CNY",report.balanceCents/100);
} finally {
  globalThis.fetch=nativeFetch;
  rmSync(scratch,{recursive:true,force:true,maxRetries:4});
  report.cleaned=true;
  save();
}
