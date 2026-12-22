import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { GrepTool, ReadTool, WriteTool } from "../src/tools/fsTools.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { PRUNE_BUDGET, pruneResult } from "../src/core/toolSchedule.ts";

async function fixture(t: TestContext, name: string, body: string) {
  const root = await mkdtemp(path.join(tmpdir(),"jys-stream-"));
  t.after(() => rm(root, { recursive:true,force:true }));
  const file = path.join(root,name);
  await writeFile(file,body);
  const ctx = { cwd:root, workspaceRoot:root, signal:new AbortController().signal, resultBudget:PRUNE_BUDGET } as ToolContext;
  const read = (input = {}, context = ctx) => ReadTool.call({file_path:name,...input},context);
  const grep = (pattern:string, input = {}) => GrepTool.call({path:name,pattern,...input},ctx);
  return {file,ctx,read,grep};
}

test("large logs: find middle failure and keep context, tail, CRLF and write protection", async t => {
  const line = "INFO worker=413 retry=2 status=waiting for upstream service\r\n";
  const log = line.repeat(200_000)+"before\r\nERROR order_31008\r\nafter\r\n"+line.repeat(200_000)+"end";
  const {file,ctx,read,grep} = await fixture(t,"worker.log",log);
  const start = performance.now();
  const result = await grep("order_31008",{max_results:1,context:1});
  assert.match(result.content,/200001\tbefore\n200002\tERROR order_31008\n200003\tafter/);
  const ms = performance.now() - start;
  const tail = await read({offset:400004});
  assert.match(tail.content,/400004\tend/);
  assert.equal(tail.metadata?.lines,400004);
  t.diagnostic("benchmark " + log.length + " bytes, grep " + Math.round(ms) + "ms, Read last line " + Math.round(performance.now()-start-ms)+"ms");
  const write = await WriteTool.call({file_path:file,content:"half"},ctx);
  assert.equal(write.isError,true);
  assert.equal((await stat(file)).size,log.length);
});

test("single-line JSON: Grep column locates middle evidence after masking across streamed blocks", async t => {
  const body = JSON.stringify({apiKey:"hidden-raw-value",payload:"a".repeat(3000000)+"中间定位📝"+"z".repeat(3000000)});
  const {read,grep} = await fixture(t,"events.json",body);
  const start = performance.now();
  const found = await grep("中间定位",{max_results:1});
  const column = Number(/Read column=(\d+)/.exec(found.content)?.[1]);
  assert.ok(column>2900000);
  assert.match(found.content,/中间定位📝/);
  assert.ok(found.content.length<600);
  const page = await read({column,limit:1});
  assert.match(page.content,/中间定位📝/);
  assert.ok(page.content.length<2400);
  assert.deepEqual(page.metadata?.next, {offset:1,column:column+2048});
  t.diagnostic("benchmark JSON search + column read " + Math.round(performance.now()-start)+"ms");
  assert.equal((await grep("hidden-raw-value")).metadata?.count,0);
  const first = await read({limit:1});
  assert.match(first.content,/\[REDACTED\]/);
  assert.doesNotMatch(first.content,/中间定位|hidden-raw-value/);
  assert.equal((await read({column,limit:1})).metadata?.cached,true);
});

test("Read continuation reconstructs every code point without gaps after loop pruning",async t => {
  const line = "a".repeat(15999)+"🦊"+"文".repeat(48000)+"🚀";
  const {read,ctx} = await fixture(t,"wide.txt","\uFEFF"+line+"\r\nend");
  const direct = await read({limit:1},{...ctx,resultBudget:undefined});
  assert.ok(direct.content.length>40000);
  for(const args of [{},{limit:1}]) {
    let restored = "";
    let cursor = {offset:1,column:1};
    for(let i=0;i<32;i++) {
      const page = await read({...args,...cursor});
      assert.equal(pruneResult(page.content),page.content);
      const text = /^1\t(.*)$/m.exec(page.content)?.[1];
      assert.ok(text && !/[\uD800-\uDFFF]/u.test(text));
      restored+=text;
      cursor = page.metadata?.next as typeof cursor;
      if (!cursor || cursor.offset!==1) break;
      assert.equal(cursor.column,restored.length+1);
    }
    assert.equal(restored,line);
  }
});

test("offset, search and cached reads respect multiline secret state and cancellation",async t => {
  const header = "z".repeat(65535)+"🚀\r\n";
  const {read,grep,ctx} = await fixture(t,"mask.log",header+
    'SECRET="first\nprivate1\nlast"\n-----BEGIN RSA PRIVATE KEY-----\nprivate2\n-----END RSA PRIVATE KEY-----\n'+
    'PASSWORD="-----BEGIN PRIVATE KEY-----\nprivate3\n-----END PRIVATE KEY-----\nprivate4"\nvisible\n'+"more\n".repeat(410000));
  assert.match((await read({column:65536})).content,/🚀/);
  const page = await read({offset:3,limit:10});
  assert.doesNotMatch(page.content,/private\d|last"/);
  assert.match(page.content,/visible/);
  assert.equal((await grep("private[1-4]")).metadata?.count,0);
  await assert.rejects(read({offset:3,limit:10},{...ctx,signal:AbortSignal.abort()}),{name:"AbortError"});
});

test("binary and exceptionally long lines fail explicitly, directory search reports skipped files", async t => {
  const {file,read,grep} = await fixture(t,"binary.dat","a\0"+"b".repeat(2100000));
  assert.match((await read()).content,/Binary file/);
  assert.equal((await grep("a",{path:"."})).metadata?.skipped,1);
  await writeFile(file,"q".repeat(32*1024*1024+1));
  assert.match((await read()).content,/exceeds 32 Mi/);
  assert.equal((await grep("a")).isError,true);
});
