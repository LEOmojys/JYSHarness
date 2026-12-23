import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAIProvider } from "../src/providers/openai.ts";
import { userMessage } from "../src/core/types.ts";
import { ProviderError } from "../src/providers/types.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { summarizeTranscript } from "../src/context/compaction.ts";
import { prepareCall } from "../src/tools/registry.ts";

/** 起一个只会吐 SSE 的假 /chat/completions，块按真实实现的分片方式切。 */
async function withServer(
  chunks: string[],
  handler: (chunks: string[]) => Promise<void>,
  opts: { status?: number; headers?: Record<string, string>; body?: string } = {},
): Promise<void> {
  const server = createServer((_req, res) => {
    if (opts.body !== undefined) {
      res.writeHead(opts.status ?? 200, { "content-type": "application/json", ...(opts.headers ?? {}) });
      res.end(opts.body);
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const c of chunks) res.write(c);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  // 预热：确认 listen 后端口真的可连。
  // 并行跑大量测试文件时，Windows 上偶发 "fetch failed"（进程还没开始 accept 就被连），
  // 那不是被测逻辑的问题，等它能连上再开始，避免把环境抖动记成失败。
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      await fetch("http://127.0.0.1:" + port + "/__warmup");
      break;
    } catch {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  try {
    await handler([String(port)]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function providerFor(port: string) {
  return new OpenAIProvider({ apiKey: "test-key", baseUrl: "http://127.0.0.1:" + port, model: "gpt-test" });
}

test("summary: incomplete HTTP streams cannot be committed by either provider", async () => {
  for (const kind of ["openai", "anthropic"]) {
    const chunk = kind === "openai" ? { choices: [{ delta: { content: "partial" } }] } :
      { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } };
    await withServer(["data: " + JSON.stringify(chunk) + "\n\n"], async ([port]) => {
      const provider = kind === "openai" ? providerFor(port) :
        new AnthropicProvider({ apiKey: "fake", baseUrl: "http://127.0.0.1:" + port });
      assert.equal(await summarizeTranscript(provider, "test", [userMessage("summarise this")]), null);
    });
  }
});

async function collect(p: OpenAIProvider) {
  const events: { type: string; text?: string; message?: { content: unknown[]; stopReason?: string; usage?: unknown } }[] = [];
  for await (const ev of p.stream({
    model: "gpt-test",
    system: "be brief",
    messages: [userMessage("hi")],
    tools: [{ name: "Read", description: "read", inputSchema: { type: "object", properties: {} } }],
    maxTokens: 100,
  })) {
    events.push(ev as never);
  }
  return events;
}

test("malformed streamed arguments never reach even a zero-argument tool", async () => {
  const fragment = '{"private":"unfinished';
  for (const api of ["openai", "anthropic"]) {
    const frames = api === "openai" ? [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "Report", arguments: fragment } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ] : [
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Report", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: fragment } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
    ];
    await withServer(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n"), async ([port]) => {
      const provider = api === "openai" ? providerFor(port) :
        new AnthropicProvider({apiKey:"fake",baseUrl:"http://127.0.0.1:" + port});
      let checked = false;
      for await (const event of provider.stream({
        model:"test", system:"test", messages:[userMessage("report")], tools:[], maxTokens:100,
      })) {
        if (event.type !== "done") continue;
        const block = event.message.content[0];
        assert.ok(block.type === "tool_use");
        assert.doesNotMatch(JSON.stringify(block), /unfinished/);
        const prepared = prepareCall({ get: () => assert.fail("lookup was reached"), names: () => [] }, block);
        assert.match(prepared.validationError ?? "", /JSON object/);
        checked = true;
      }
      assert.ok(checked);
    });
  }
});

test("openai wire: text deltas stream and end with one assistant message", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ];
  await withServer(chunks, async ([port]) => {
    const events = await collect(providerFor(port));
    const deltas = events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
    assert.equal(deltas, "Hello");
    const done = events[events.length - 1];
    assert.equal(done.type, "done");
    assert.equal(done.message?.stopReason, "end_turn");
    assert.deepEqual((done.message?.content[0] as { text: string }).text, "Hello");
  });
});

test("openai wire: tool_calls are assembled from split deltas", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"checking"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"Read","arguments":"{\\"file"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"_path\\":\\"a.ts\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    "data: [DONE]\n\n",
  ];
  await withServer(chunks, async ([port]) => {
    const events = await collect(providerFor(port));
    const done = events[events.length - 1];
    assert.equal(done.message?.stopReason, "tool_use");
    const call = (done.message?.content as { type: string; id: string; name: string; input: Record<string, unknown> }[])[1];
    assert.equal(call.type, "tool_use");
    assert.equal(call.id, "call_a");
    assert.equal(call.name, "Read");
    assert.deepEqual(call.input, { file_path: "a.ts" });
  });
});

test("openai wire: function names stream as fragments and repeated full names are deduplicated", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_name","function":{"name":"get_","arguments":"{}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"weather"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_repeat","function":{"name":"Read","arguments":"{}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"name":"Read"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    "data: [DONE]\n\n",
  ];
  await withServer(chunks, async ([port]) => {
    const events = await collect(providerFor(port));
    const done = events[events.length - 1];
    const calls = (done.message?.content as { type: string; name: string }[]).filter((b) => b.type === "tool_use");
    assert.deepEqual(calls.map((c) => c.name), ["get_weather", "Read"]);
  });
});

test("openai wire: usage is carried through (including cached tokens)", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":8}}}\n\n',
    "data: [DONE]\n\n",
  ];
  await withServer(chunks, async ([port]) => {
    const events = await collect(providerFor(port));
    const done = events[events.length - 1] as never as { message: { usage: Record<string, number>; stopReason: string } };
    // 与 Anthropic 语义对齐：inputTokens **不含**缓存命中段（prompt_tokens - cached）。
    // 否则 costBreakdown 会把命中段按 1.1x 计两次，cacheHitRate 的分母也翻倍。
    assert.equal(done.message.usage.inputTokens, 4);
    assert.equal(done.message.usage.outputTokens, 3);
    assert.equal(done.message.usage.cacheReadTokens, 8);
    assert.equal(done.message.usage.inputTokens + done.message.usage.cacheReadTokens, 12, "total prompt tokens are preserved");
    assert.equal(done.message.stopReason, "end_turn");
  });
});

test("openai wire: max_tokens finish maps to the max_tokens stop reason", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"cut"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
    "data: [DONE]\n\n",
  ];
  await withServer(chunks, async ([port]) => {
    const events = await collect(providerFor(port));
    const done = events[events.length - 1];
    assert.equal(done.message?.stopReason, "max_tokens");
  });
});

test("openai wire: a rate limit surfaces a retryable ProviderError", async () => {
  await withServer(
    [],
    async ([port]) => {
      const p = providerFor(port);
      await assert.rejects(
        () => collect(p),
        (err: unknown) => {
          assert.ok(err instanceof ProviderError);
          // 是否可重试由 kind 决定（循环那边按 kind 判断），错误对象本身没有 retryable 字段
          assert.equal(err.kind, "rate_limit");
          assert.equal(err.status, 429);
          assert.equal(err.retryAfterMs, 7000, "Retry-After 头要换算成毫秒");
          return true;
        },
      );
    },
    { status: 429, headers: { "retry-after": "7" }, body: JSON.stringify({ error: { message: "slow down" } }) },
  );
});

test("openai wire: multimodal user content uses the array form", async () => {
  const chunks = ["data: [DONE]\n\n"];
  let seen = "";
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => {
      raw += d;
    });
    req.on("end", () => {
      seen = raw;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(chunks.join(""));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  try {
    const p = providerFor(String(port));
    for await (const _ev of p.stream({
      model: "gpt-test",
      system: "",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", mediaType: "image/png", data: "AAA" },
          ],
        } as never,
      ],
      tools: [],
      maxTokens: 10,
    })) {
      /* drain */
    }
    const body = JSON.parse(seen) as { messages: { role: string; content: unknown }[] };
    const user = body.messages.find((m) => m.role === "user")!;
    assert.ok(Array.isArray(user.content), "image content must be an array");
    const parts = user.content as { type: string }[];
    assert.equal(parts[0].type, "text");
    assert.equal(parts[1].type, "image_url");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("openai wire: reasoningEffort is sent only when configured", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ];
  let seen = "";
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += String(c)));
    req.on("end", () => {
      seen = raw;
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const c of chunks) res.write(c);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  try {
    const run = async (provider: OpenAIProvider) => {
      for await (const _ of provider.stream({
        model: "deepseek-flash",
        system: "s",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [],
        maxTokens: 64,
      })) {
        /* drain */
      }
    };
    const base = { apiKey: "k", baseUrl: "http://127.0.0.1:" + port, model: "deepseek-flash" };
    await run(new OpenAIProvider({ ...base, reasoningEffort: "low" }));
    assert.equal((JSON.parse(seen) as { reasoning_effort?: string }).reasoning_effort, "low");
    await run(new OpenAIProvider(base));
    assert.equal((JSON.parse(seen) as { reasoning_effort?: string }).reasoning_effort, undefined);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("openai wire: reasoning_content becomes thinking_delta, not answer text", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"先想一下"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"再算一下"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n",
  ];
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const c of chunks) res.write(c);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  try {
    const p = new OpenAIProvider({ apiKey: "k", baseUrl: "http://127.0.0.1:" + port, model: "m" });
    const events: { type: string; text?: string; message?: { content: unknown[] } }[] = [];
    for await (const ev of p.stream({
      model: "m",
      system: "",
      messages: [userMessage("hi")],
      tools: [],
      maxTokens: 64,
    })) {
      events.push(ev as never);
    }
    const thinking = events.filter((e) => e.type === "thinking_delta").map((e) => e.text).join("");
    assert.equal(thinking, "先想一下再算一下", "reasoning must arrive as thinking_delta");
    const done = events[events.length - 1];
    const blocks = done.message?.content as { type: string; text: string }[];
    // 推理作为独立的 thinking 块保留在消息里（UI 折叠展示），
    // 但**不能**混进正文 text 块 —— 否则用户会把模型的自言自语当答案。
    assert.deepEqual(blocks.map((b) => b.type), ["thinking", "text"]);
    assert.equal(blocks[0].text, "先想一下再算一下");
    assert.deepEqual(blocks.filter((b) => b.type === "text").map((b) => b.text), ["答案"]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});


test("DeepSeek compatible usage: hit and miss counters without cached_tokens are not billed twice", async () => {
  const usage = { prompt_tokens: 12, prompt_cache_hit_tokens: 8, prompt_cache_miss_tokens: 4, completion_tokens: 3 };
  await withServer([`data: ${JSON.stringify({choices:[{delta:{content:"ok"},finish_reason:"stop"}],usage})}\n\n`, "data: [DONE]\n\n"], async ([port]) => {
    const events = await collect(providerFor(port));
    assert.deepEqual(events.at(-1)?.message?.usage, {inputTokens:4,cacheReadTokens:8,outputTokens:3});
  });
});

test("DeepSeek tool replay preserves exact reasoning but never crosses model/provider or enters plain chat", async () => {
  const wire: {messages: {role:string; reasoning_content?:string}[]}[] = [];
  const server = createServer(async (req,res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    wire.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.end('data: {"choices":[{"delta":{"reasoning_content":"  saved trace\\n","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  try {
    const baseUrl = "http://127.0.0.1:"+(server.address() as AddressInfo).port;
    const tools = [{name:"Read",description:"read",inputSchema:{type:"object" as const}}];
    const history = [userMessage("hi")];
    for (const [id, model, withTools] of [["deepseek","a",true],["deepseek","a",true],["deepseek","b",true],["openai","a",true],["deepseek","a",false]] as const) {
      const p = new OpenAIProvider({apiKey:"k",baseUrl,model,id});
      for await (const ev of p.stream({system:"",model,tools:withTools?tools:[],messages:history,maxTokens:64})) {
        if (wire.length===1 && ev.type==="done") history.push(ev.message);
      }
    }
    assert.equal(wire[1]!.messages[1]!.reasoning_content,"  saved trace\n");
    for (const req of wire.slice(2)) assert.equal(req.messages[1]!.reasoning_content,undefined);
  } finally { await new Promise<void>(r=>server.close(()=>r())); }
});
