import { test } from "node:test";
import assert from "node:assert/strict";
import { projectModelHistory } from "../src/context/modelHistory.ts";
import { estimateMessagesTokens, estimatorFor, estimateTokens, extendedBudget } from "../src/util/tokens.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MockProvider } from "../src/providers/mock.ts";
import type { ModelRequest } from "../src/providers/types.ts";
import { Session } from "../src/core/session.ts";
import { Logger } from "../src/util/log.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { queryLoop, withEphemeral } from "../src/core/query.ts";
import { ReadTool } from "../src/tools/fsTools.ts";
import type { Message, ToolResultBlock } from "../src/core/types.ts";

function batch(id: number, name = "Read", content = "source data\n".repeat(1_000)): Message[] {
  return [
    { role: "assistant", content: [{ type: "tool_use", id: `t${id}`, name, input: { file_path: "file.ts", offset: id } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `t${id}`, content }] },
  ];
}

const result = (messages: Message[], id: number) => messages
  .flatMap((message) => message.content)
  .find((block): block is ToolResultBlock => block.type === "tool_result" && block.tool_use_id === `t${id}`)!;

test("model history trims old batches together while preserving recent output, exact pairs, and the cached prefix", () => {
  const original: Message[] = [
    { role: "user", content: [{ type: "text", text: "Keep this requirement verbatim" }] },
    ...Array.from({ length: 12 }, (_, i) => batch(i)).flat(),
  ];
  const seven = original.slice(0, 15);
  assert.equal(projectModelHistory(seven), seven);
  const eight = original.slice(0, 17);
  const projected = projectModelHistory(eight);
  assert.equal(projected[0], original[0]);
  assert.equal(projected[1], original[1]);
  assert.match(result(projected, 0).content, /targeted Read/);
  assert.ok(result(eight, 0).content.length > 10_000);
  assert.equal(result(projected, 4), result(eight, 4));
  assert.equal(result(projected, 7), result(eight, 7));
  assert.deepEqual(projectModelHistory(original.slice(0, 23)).slice(0, 17), projected);
  assert.match(result(projectModelHistory(original), 4).content, /shortened/);
  assert.ok(estimateMessagesTokens(projected) < 0.6 * estimateMessagesTokens(eight));
});

test("model history retains exit codes and middle diagnostics and preserves extension output", () => {
  const failure = "exit_code=1\n" + "progress\n".repeat(800) + "AssertionError: exact diagnostic\n" + "progress\n".repeat(800);
  const original = [...batch(0, "Bash", failure), ...batch(1, "McpResult"),
    ...Array.from({ length: 6 }, (_, i) => batch(i + 2)).flat()];
  const projected = projectModelHistory(original);
  const value = result(projected, 0).content;
  assert.match(value, /^exit_code=1/);
  assert.match(value, /AssertionError: exact diagnostic/);
  assert.ok(value.length < 3_600);
  assert.equal(result(projected, 1), result(original, 1));
});

test("runtime context is attached once at the initiating user message across tool calls", () => {
  const anchor: Message = { role: "user", content: [{ type: "text", text: "request" }] };
  const first = withEphemeral([anchor], "runtime", anchor);
  const next = withEphemeral([anchor, ...batch(1)], "runtime", anchor);
  assert.deepEqual(next[0], first[0]);
  assert.equal(JSON.stringify(next).match(/runtime/g)?.length, 1);
  assert.equal(anchor.content.length, 1);
});


test("normal session projects the same history for token counting and streaming while preserving persisted output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jys-history-"));
  const counts: ModelRequest[] = [];
  class CountingProvider extends MockProvider {
    override async countTokens(request: ModelRequest): Promise<number> {
      counts.push(request);
      return 19_000;
    }
  }
  const provider = new CountingProvider([{ text: "done" }]);
  const history = Array.from({ length: 8 }, (_, i) => batch(i)).flat();
  const session = new Session({
    workspaceRoot: root,
    provider, model: provider.model, logger: new Logger("error"), rules: emptyRuleSet(),
    settings: { maxTurns: 3, permissionMode: "default", sandboxMode: "workspace-write" },
    contextWindow: 32_000,
    approve: async () => "deny",
  });
  await session.init();
  await session.replaceMessages(history);
  const events = [];
  for await (const event of session.send("current request", new AbortController().signal)) events.push(event);
  assert.equal(provider.requests.length, 1);
  assert.equal(counts.length, 1);
  const request = provider.requests[0]!;
  assert.deepEqual(counts[0]!.messages, request.messages);
  assert.match(result(request.messages, 0).content, /shortened/);
  assert.equal(result(request.messages, 7).content, result(history, 7).content);
  assert.ok(events.some((event) => event.type === "done" && event.reason === "completed"));
  assert.equal(result((await session.store.load(session.sessionId)).messages, 0).content, result(history, 0).content);
});

test("DeepSeek keeps an affordable tool prefix intact and still projects it under pressure", async () => {
  for (const [contextWindow, batches, extension, keep] of [
    [256_000, 8, false, true], [32_000, 8, false, false],
    [256_000, 8, true, true], [80_000, 8, true, false], [256_000, 10, false, false],
  ] as const) {
    const history = Array.from({ length: batches }, (_, i) => batch(i)).flat();
    const mock = new MockProvider([{text: "done"}]);
    const root = await mkdtemp(path.join(os.tmpdir(), "jys-cache-prefix-"));
    const session = new Session({ workspaceRoot: root, model: "test", logger: new Logger("error"),
      rules: emptyRuleSet(), provider: {id:"deepseek", model:"test", stream:mock.stream.bind(mock)},
      approve:async () => "deny", settings:{maxTurns:1,permissionMode:"default",sandboxMode:"workspace-write"}, contextWindow });
    await session.init();
    if (extension) session.setExtensionTools([{ ...ReadTool, name: "Documentation", description: "schema ".repeat(2400) }]);
    await session.replaceMessages(history);
    for await (const _ of session.send("finish", new AbortController().signal)) { /* drain */ }
    assert.equal(mock.requests.length, 1);
    const sent = result(mock.requests[0]!.messages,0).content;
    if (keep) assert.equal(sent, result(history,0).content);
    else assert.match(sent,/Older tool output shortened/);
  }
});

test("DeepSeek freezes a projected prefix across new tool batches while there is window headroom", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jys-frozen-prefix-"));
  await writeFile(path.join(root, "sample.txt"), "a\nb\nc\nd\ne\n");
  const mock = new MockProvider([
    ...Array.from({ length: 5 }, (_, i) => ({ toolCalls: [{ name: "Read", input: { file_path: "sample.txt", offset: i+1, limit: 1 } }] })),
    { text: "done" },
  ]);
  const history = Array.from({ length: 8 }, (_, i) => batch(i)).flat();
  const session = new Session({ workspaceRoot: root, model: "test", logger: new Logger("error"),
    rules: emptyRuleSet(), provider: {id:"deepseek",model:"test",stream:mock.stream.bind(mock)},
    approve:async()=>"allow", settings:{maxTurns:8,permissionMode:"default",sandboxMode:"workspace-write"}, contextWindow:40_000 });
  await session.init();
  await session.replaceMessages(history);
  for await (const _ of session.send("finish", new AbortController().signal)) { /* drain */ }
  assert.equal(mock.requests.length, 6);
  const first = mock.requests[0]!.messages;
  assert.match(result(first,0).content,/Older tool output shortened/);
  assert.equal(result(first,4).content,result(history,4).content);
  for (const req of mock.requests.slice(1)) assert.deepEqual(req.messages.slice(0,first.length),first);
  assert.equal(result(session.messages,0).content,result(history,0).content);
});

test("DeepSeek keeps an already-sent prefix when measured input crosses only the projection target", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jys-warm-prefix-"));
  const history = Array.from({ length: 7 }, (_, i) => batch(i, "Read", "source\n".repeat(400))).flat();
  const mock = new MockProvider([{toolCalls:[{name:"Glob",input:{pattern:"*.ts"}}]}, {text:"done"}]);
  const provider = {
    id:"deepseek", model:"test",
    async *stream(req: ModelRequest) {
      for await (const ev of mock.stream(req)) {
        if (ev.type === "done") ev.message.usage = {inputTokens:1000, cacheReadTokens:31_000, outputTokens:10};
        yield ev;
      }
    },
  };
  const session = new Session({workspaceRoot:root,provider,model:"test",logger:new Logger("error"),rules:emptyRuleSet(),
    contextWindow:80_000, approve:async()=>"allow",settings:{maxTurns:3,permissionMode:"default",sandboxMode:"workspace-write"}});
  await session.init();
  await session.replaceMessages(history);
  for await (const _ of session.send("check",new AbortController().signal)) { /* drain */ }
  assert.equal(mock.requests.length,2);
  const [before,after] = mock.requests;
  assert.deepEqual(after!.messages.slice(0,before!.messages.length), before!.messages);
});

test("measured prefixes require identical messages and never discount fresh dense blocks", () => {
  const prefix = batch(1);
  const previous = {view:prefix,raw:6000,input:4000};
  assert.equal(extendedBudget(previous,[...prefix,...batch(2)],8000,0.6),6032);
  assert.equal(extendedBudget(previous,[...prefix,...batch(2)],8000,1.5),7032);
  assert.equal(extendedBudget(previous,batch(1),6000,1),undefined);
  assert.equal(extendedBudget(previous,prefix.slice(1),6000,1),undefined);
  assert.equal(extendedBudget(previous,prefix,5999,1),undefined);
  assert.equal(estimatorFor("compatible","deepseek-flash"),estimateTokens);
  assert.equal(estimatorFor("deepseek","deepseek-pro"),estimateTokens);
  const codes = "0123456789,".repeat(500);
  assert.ok(estimatorFor("deepseek","deepseek-flash")(codes) > estimateTokens(codes)*1.5);
});

test("query loop preserves a warm measured prefix only when the next request fits", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),"jys-prefix-usage-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,"data.txt"),"x".repeat(5000));
  const model = "deepseek-flash";
  for (const [input,cached,keep] of [[2400,2000,true],[2400,0,false],[4500,4000,false],[5500,5200,false]] as const) {
    const mock = new MockProvider([{toolCalls:[{name:"Read",input:{file_path:"data.txt"}}]},{text:"done"}]);
    const provider = {id:"deepseek",model,async *stream(req: ModelRequest) {
      for await (const event of mock.stream(req)) {
        if (event.type==="done") event.message.usage={inputTokens:input-cached,cacheReadTokens:cached,outputTokens:10};
        yield event;
      }
    }};
    const messages = Array.from({length:7},(_,i)=>batch(i,"Read","a".repeat(2000))).flat();
    messages.push({role:"user",content:[{type:"text",text:"review"}]});
    const logger = new Logger("error");
    const signal = new AbortController().signal;
    for await (const _ of queryLoop({
      provider,model,messages,systemPrompt:"test",ephemeralContext:"runtime",tools:[ReadTool],
      preloadedToolMap:new Map([["Read",ReadTool]]), contextWindow:8000, maxTurns:2,maxTokens:5000,
      compaction:{softLimit:5000,targetTokens:3000,microcompactAge:8,keepRecentMessages:12},
      permission:{mode:"default",rules:emptyRuleSet(),sandboxMode:"workspace-write",workspaceRoot:root},
      toolContext:{workspaceRoot:root,cwd:root,sandbox:{mode:"workspace-write",workspaceRoot:root},signal,logger,depth:0},
      logger,sessionId:"budget",signal,approve:async()=>"allow",
    })) { /* drain */ }
    assert.equal(mock.requests.length,2);
    const next = mock.requests[1]!;
    assert.equal(result(next.messages,0).content.length===2000,keep,"usage "+input+" cached "+cached);
    if (keep) {
      const first = mock.requests[0]!.messages;
      assert.deepEqual(next.messages.slice(0,first.length),first);
      assert.ok(next.maxTokens>3700 && next.maxTokens<4100);
    }
  }
});
