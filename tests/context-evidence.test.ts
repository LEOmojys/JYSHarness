import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildSummaryPrompt, microcompact, summarizeTranscript, SUMMARY_SYSTEM } from "../src/context/compaction.ts";
import { foldProse, groupMaterial } from "../src/context/summaryMaterial.ts";
import { projectModelHistory } from "../src/context/modelHistory.ts";
import { Session } from "../src/core/session.ts";
import { userMessage, getText, type Message } from "../src/core/types.ts";
import { pruneResult } from "../src/core/toolSchedule.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import { truncateOutput } from "../src/util/truncate.ts";
import { estimateFlashTokens, estimateTokens } from "../src/util/tokens.ts";

const logger = new Logger("error");
const signal = () => new AbortController().signal;
const body = (message: Message) => getText(message.content);
const text = (p: MockProvider) => p.requests.map(r => body(r.messages[0]!)).join("\n");

function reports(chars: number) {
  return Array.from({length: 120}, (_, i) => userMessage("Batch " + i + "\n" +
    "a".repeat(chars) + " RECORD-" + (2000 + i) + "\n" + "b".repeat(chars) + " complete"));
}

test("Flash summary requests split dense payloads before the generic estimate reaches the limit", async () => {
  const model = "deepseek-flash";
  const p = new MockProvider([{text:"first"},{text:"second"},{text:"third"}]);
  const provider = { id:"deepseek", model, stream:p.stream.bind(p) };
  const history = Array.from({length:18},(_,i)=>userMessage(
    "source-"+i+"\n"+"ABcd98Ef37GHijKLMNopqr+".repeat(400)+"\nend-"+i));
  const note = await summarizeTranscript(provider,model,history,{contextWindow:128000});
  assert.ok(note);
  assert.equal(p.requests.length,2);
  for (const request of p.requests) assert.ok(estimateFlashTokens(body(request.messages[0]))<81000);
  for(let i=0;i<history.length;i++) assert.ok(text(p).includes(body(history[i])));
});

test("long reports: retain all 120 middle markers, bounded calls, no synthetic evidence in the source", async () => {
  for (const window of [258000,384000,512000]) {
    const messages = reports(Math.floor(window / 250));
    const p = new MockProvider(Array.from({length:4}, () => ({text:"part delivered"})));
    const summary = await summarizeTranscript(p,"mock",messages,{contextWindow:window});
    assert.ok(summary);
    assert.ok(p.requests.length > 1 && p.requests.length <= 4);
    assert.ok(p.requests.every(r=>estimateTokens(body(r.messages[0])) < 81_000));
    const transcript = text(p);
    for (let i=0;i<120;i++) assert.ok(transcript.includes("RECORD-"+(2000+i)),String(i));
    assert.match(body(summary),/RECORD-2119/);
    assert.ok(!JSON.stringify(messages).includes("part delivered"));
  }
});

test("repeated prose and successful counter runs shrink without losing changed values, code or a gap", () => {
  const input = Array.from({length: 150}, (_,i) => "任务流水号"+(50000+i)+"处理完成。").join("");
  const raw = input + "更正：改为 AB-8230。"+input.replace("50090处理完成","50090失败");
  const folded = foldProse(raw);
  assert.ok(folded.length < raw.length/4);
  assert.match(folded,/50000.*50149.*AB-8230.*50089.*50090失败.*50091.*50149/);
  assert.equal(foldProse("function check() {\n"+raw+"}"),"function check() {\n"+raw+"}");
  const block = "changes " + "界".repeat(1200) + "🚀".repeat(500);
  const groups = groupMaterial([block], 401, 180);
  const pieces = groups.flat();
  assert.ok(pieces.every(s=>!/(?:[\uD800-\uDBFF]$|^[\uDC00-\uDFFF])/.test(s) && estimateTokens(s)<=180));
  assert.equal(pieces.map(x=>x.replace(/^\[continued\] /,"")).join(""),block);
});

test("a masked middle failure survives tool limits, projection, microcompaction, summary and fact repair", async () => {
  const lines = "progress\n".repeat(3500);
  const error = "AssertionError: ROOT-CAUSE-5274 in billing.ts";
  const raw = lines+error+"\n"+lines;
  const output = pruneResult(truncateOutput(raw).content);
  assert.match(output,/ROOT-CAUSE-5274/);
  const log:Message = {role:"user",content:[{type:"tool_result",tool_use_id:"call",content:output+"\nAPI_KEY=hidden-12345"}]};
  const action:Message = {role:"assistant",content:[{type:"tool_use",id:"call",name:"Bash",input:{}}]};
  assert.match(JSON.stringify(projectModelHistory([action,log],{overflow:true})), /ROOT-CAUSE-5274/);
  const stub=microcompact([log],0).messages;
  assert.match(JSON.stringify(stub),/ROOT-CAUSE-5274/);
  const prompt=buildSummaryPrompt([log]);
  assert.match(prompt,/ROOT-CAUSE-5274/);
  assert.doesNotMatch(prompt,/hidden-12345/);
  const note=await summarizeTranscript(new MockProvider([{text:"Test failed."}]),"mock",[log]);
  assert.match(body(note!),/ROOT-CAUSE-5274/);
  assert.doesNotMatch(body(note!),/hidden-12345/);
});

test("exact evidence preserves corrections, never drafts or secrets, across incremental compaction", async () => {
  const p=new MockProvider([{text:"Prior work."},{text:"Finished."}]);
  const history=[userMessage("必须使用版本 REL-4135。"),userMessage("更正：改为 REL-9062。"),
    userMessage("API_KEY=HIDDEN-3400"), userMessage("notes ".repeat(5000))];
  history[1].content.push({type:"thinking",text:"DRAFT-3434"});
  const first=await summarizeTranscript(p,"mock",history);
  assert.match(body(first!),/REL-4135[\s\S]*REL-9062/);
  assert.doesNotMatch(text(p)+body(first!),/DRAFT-3434|HIDDEN-3400/);
  const second=await summarizeTranscript(p,"mock",[first!,userMessage("next ".repeat(5000))]);
  assert.match(body(second!),/Prior work\.[\s\S]*REL-9062[\s\S]*Finished/);
  assert.doesNotMatch(body(p.requests[1].messages[0]),/Prior work/);
});

async function makeSession(p:MockProvider, root?:string, id?:string) {
  const workspaceRoot = root ?? await mkdtemp(path.join(os.tmpdir(),"jys-evidence-"));
  const s = new Session({workspaceRoot, sessionId:id,settings:{maxTurns:8},rules:emptyRuleSet(),
    provider:p,model:p.model,contextWindow:258000,logger,approve:async()=>"deny"});
  await s.init();
  return s;
}

test("a broken segment never replaces the original snapshot, even after restart",async()=>{
  const p=new MockProvider([{text:"part one"},{text:"half",stopReason:"max_tokens"}]);
  const s=await makeSession(p);
  const history=[userMessage("goal"),...reports(2400),userMessage("finish")];
  await s.replaceMessages(history);
  const result=await s.compactNow();
  assert.deepEqual(result.applied,[]);
  assert.match(result.warning??"",/未完成/);
  assert.equal(p.requests.length,2);
  assert.equal(s.stats.outputTokens,180);
  const reloaded=await makeSession(p,s.workspaceRoot,s.sessionId);
  assert.deepEqual(reloaded.messages,history);
  assert.equal(reloaded.stats.outputTokens,180);
});

test("revoking the task during the first segment prevents later calls",async()=>{
  let current=true;
  const p=new MockProvider([{text:"old"}]);
  const note=await summarizeTranscript(p,p.model,reports(2500),{
    isCurrent:()=>current,onUsage:()=>{current=false},
  });
  assert.equal(note,null);
  assert.equal(p.requests.length,1);
});

test("SearchHistory: recover original text after restart, protect resets, tools, workspace, reasoning and secrets",async()=>{
  const p=new MockProvider([{text:"short summary"},{toolCalls:[{name:"SearchHistory",input:{query:"archived fact"}}]},{text:"recovered"}]);
  const s=await makeSession(p);
  const goal=userMessage("Start");
  const original=userMessage("archived fact: purple finch\nAPI_KEY=private123456");
  original.content.push({type:"thinking",text:"draft-7756"});
  await s.replaceMessages([goal,original,...Array.from({length:24},()=>userMessage("记录".repeat(2500)))]);
  assert.ok((await s.compactNow()).applied.length);
  const restored=await makeSession(p,s.workspaceRoot,s.sessionId);
  assert.ok(!JSON.stringify(restored.messages).includes("purple finch"));
  const events=[];
  for await(const e of restored.send("查找历史颜色",signal()))events.push(e);
  assert.equal(p.requests[0].system,SUMMARY_SYSTEM);
  const hit=events.find(e=>e.type==="tool_end");
  assert.ok(hit?.type==="tool_end");
  assert.match(hit.result.content,/purple finch/);
  assert.doesNotMatch(hit.result.content,/private123456|draft-7756/);
  const lookup=(q:string,tools=false)=>s.store.search(s.sessionId,s.workspaceRoot,q,tools,signal());
  assert.deepEqual(await s.store.search(s.sessionId,s.workspaceRoot+"-other","purple",false,signal()),[]);
  assert.deepEqual(await lookup("draft-7756"),[]);
  await restored.replaceMessages([{role:"user",content:[{type:"tool_result",tool_use_id:"x",content:"saved evidence"}]}]);
  assert.deepEqual(await lookup("purple"),[]);
  assert.deepEqual(await lookup("saved evidence"),[]);
  assert.equal((await lookup("saved evidence",true)).length,1);
  restored.clear();await restored.flushPersist();
  assert.deepEqual(await lookup("saved evidence",true),[]);
  assert.deepEqual((await makeSession(p,s.workspaceRoot,s.sessionId)).messages,[]);
});

test("aligned log columns keep variable fields, counter gaps, leading zeros and exceptions",()=>{
  const lines=Array.from({length:100},(_,i)=>"Worker "+String(101+i).padStart(5,"0")+" completed, queue length "+(i===25?972:51)+", status ok");
  lines[55]="Worker 00156 error: dispatch 14387 timed out";
  lines[89]="Worker 00995 completed, queue length 3, status ok";
  const out=foldProse(lines.join("\n"));
  assert.ok(out.length<lines.join("\n").length/2);
  assert.match(out,/00101\.\.00155 step \+1/);
  assert.match(out,/51,972,51/);
  assert.match(out,/Worker 00156 error: dispatch 14387 timed out/);
  assert.match(out,/00189,00995,00191/);
});

test("a failed automatic segment cannot silently trigger a full-history request",async()=>{
  const p=new MockProvider([{text:"first"},{text:"incomplete",stopReason:"max_tokens"}]);
  p.tokensPerRequest=240000;
  const s=await makeSession(p);
  const history=[userMessage("original"),...reports(3800)];
  await s.replaceMessages(history);
  const events=[];
  for await(const e of s.send("continue",signal())) events.push(e);
  assert.equal(p.requests.length,2);
  assert.ok(p.requests.every(r=>r.system===SUMMARY_SYSTEM));
  assert.ok(events.some(e=>e.type==="done" && e.reason==="model_error"));
  assert.equal(s.messages.length,history.length+1);
  assert.equal(s.stats.outputTokens,180);
  assert.ok(!events.some(e=>e.type==="compaction"));
});

test("the summary fan-out is bounded, with a visible sampling warning",async()=>{
  const p=new MockProvider(Array.from({length:4},()=>({text:"handoff"})));
  const note=await summarizeTranscript(p,p.model,reports(7000),{contextWindow:1_024_000});
  assert.ok(note);
  assert.equal(p.requests.length,4);
  assert.match(body(note),/History sampled/);
  assert.ok(p.requests.every(r=>estimateTokens(body(r.messages[0]))<81_000));
});

test("SearchHistory requests approval for previous tool results and honors a rejection",async()=>{
  const p=new MockProvider([{toolCalls:[{name:"SearchHistory",input:{query:"private log",includeTools:true}}]},{text:"stopped"}]);
  const s=await makeSession(p);
  await s.replaceMessages([{role:"user",content:[{type:"tool_result",tool_use_id:"old",content:"private log"}]}]);
  await s.store.appendCompact(s.sessionId,[userMessage("operation")],1);
  const restored=await makeSession(p,s.workspaceRoot,s.sessionId);
  let asked=false;
  restored.setApprover(async r=>{asked=r.toolName==="SearchHistory";return "deny"});
  for await (const ev of restored.send("check",signal())) {
    if(ev.type==="tool_end") assert.doesNotMatch(ev.result.content,/private log/);
  }
  assert.ok(asked);
});
