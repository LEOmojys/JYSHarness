/** End-to-end lookup. Only two read-only tools, one generated file, no host prompts. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getText, userMessage } from "../src/core/types.ts";
import { queryLoop } from "../src/core/query.ts";
import { Logger } from "../src/util/log.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { realResolve } from "../src/sandbox/paths.ts";
import { createProvider, type ModelProvider } from "../src/providers/index.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { GrepTool, ReadTool } from "../src/tools/fsTools.ts";

const model = "deepseek-flash";
const live = process.argv.includes("--live");
const report = process.argv.includes("--baseline") ? "docs/context-lookup-results.json" : "docs/context-targeted-results.json";
assert(!live || !process.argv.includes("--baseline"), "Baseline is replay only");
const filename = "shipments.json";
const expected = "DEPOT-842763";
const secret = "synthetic-sensitive-32901";
const fixture = JSON.stringify({previous:"a".repeat(3000000),records:[
  {ticket:"RT-72105",apiKey:secret,diagnostic:"trace".repeat(180),destination:expected},
  {ticket:"RT-72106",destination:"DEPOT-000123"}],next:"b".repeat(3000000)});
const task = "Find the exact destination for ticket RT-72105 in shipments.json, a large single-line file. " +
  "Locate the ticket using Grep, then follow its column hint with Read. Reply only with the destination code.";
const systemPrompt = "Read only the generated fixture using relative filenames. Do not invent data.";
const turns: MockTurn[] = [];
const usage: {input:number;cached:number;output:number}[] = [];
const remote = live ? createProvider({providerName:"deepseek",model,settings:{baseUrl:"https://api.deepseek.com/v1"}}).provider :
  new MockProvider(JSON.parse(await readFile(report,"utf8")).turns);
const root = realResolve(await mkdtemp(path.join(os.tmpdir(),"jys-lookup-")));
try {
  await writeFile(path.join(root,filename),fixture);
  const tools = [GrepTool,ReadTool].map(tool=>({
    ...tool,
    validate(input:Record<string,unknown>) {
      if (input[tool.name==="Read"?"file_path":"path"] !== filename) return "Use shipments.json only.";
      if (tool.name==="Grep" && input.pattern!=="RT-72105") return "Search for the exact ticket ID.";
      return null;
    },
  }));
  const signal = AbortSignal.timeout(60000);
  const logger = new Logger("error");
  let answer = "", reason = "", calls = 0;
  const proxy: ModelProvider = {
    id:"deepseek", model,
    async *stream(req) {
      assert(++calls<=5);
      assert.equal(req.system,systemPrompt);
      const messages = structuredClone(req.messages);
      for (const m of messages) for (const b of m.content)
        if (b.type==="tool_result") b.content=b.content.replaceAll(root+path.sep,"");
      const wire = JSON.stringify(messages);
      assert(!wire.includes(secret) && !wire.includes(root) && wire.length<65000);
      assert.doesNotMatch(wire,/[a-z]:\\\\|\/(?:home|tmp|private|Users)\//i);
      for await (const event of remote.stream({...req,messages})) {
        if (event.type==="done") {
          const u = event.message.usage!;
          usage.push({input:u.inputTokens,cached:u.cacheReadTokens??0,output:u.outputTokens});
          const toolCalls = event.message.content.flatMap(b=>b.type==="tool_use"?[{name:b.name,input:b.input}]:[]);
          answer = getText(event.message.content).trim();
          turns.push(toolCalls.length?{toolCalls}:{text:answer});
        }
        yield event;
      }
    },
  };
  let located=false, recovered=false;
  for await (const ev of queryLoop({
    provider:proxy, model, systemPrompt,messages:[userMessage(task)],tools,
    preloadedToolMap:new Map(tools.map(tool=>[tool.name,tool])),
    permission:{mode:"default",rules:emptyRuleSet(),sandboxMode:"workspace-write",workspaceRoot:root},
    toolContext:{workspaceRoot:root,cwd:root,sandbox:{mode:"workspace-write",workspaceRoot:root},signal,logger,depth:0},
    signal,logger,sessionId:"lookup",maxTurns:5,maxTokens:1200,temperature:0,contextWindow:32000,approve:async()=>"deny",
  })) {
    if (ev.type==="tool_end") {
      const content=ev.result.content;
      assert(!content.includes(secret));
      if (ev.name==="Grep" && content.includes("RT-72105") && content.includes("Read column=")) {
        assert(!content.includes(expected));
        located=true;
      }
      if (ev.name==="Read" && located && content.includes(expected) && content.includes("[REDACTED]")) recovered=true;
    }
    if (ev.type==="done") {
      reason=ev.reason;
      if (ev.error) console.error("Lookup failed at request",calls,ev.error.slice(0,180));
    }
  }
  assert.equal(reason,"completed");
  assert(located && recovered);
  assert.equal(answer,expected);
  const result={model,bytes:Buffer.byteLength(fixture),turns,usage};
  if(live) await writeFile(report,JSON.stringify(result,null,2)+"\n");
  console.log(live?"live":"offline tool replay",result.bytes,answer,turns.length,live?usage:"");
} finally {
  await rm(root,{recursive:true,force:true});
}
