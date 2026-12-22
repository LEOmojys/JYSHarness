import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Session } from "../src/core/session.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { Logger } from "../src/util/log.ts";
import { startServer, type RunningServer } from "../src/server/app.ts";

const logger = new Logger("error");

async function tempWorkspace(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "mh-srv-"));
}

test("plugin routes and commands share state and reload only their workspace", async (t) => {
  const previousHome = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = await tempWorkspace();
  t.after(() => {
    if (previousHome === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = previousHome;
  });
  const a = await tempWorkspace();
  const b = await tempWorkspace();
  for (const [root, name] of [[a, "Alpha"], [b, "Beta"]]) {
    const dir = path.join(root, ".harness", "plugins", name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "plugin.json"), JSON.stringify({ name, contributes: { permissions: ["http-route"] } }));
    await writeFile(path.join(dir, "index.mjs"), `export function activate(api) {
      let calls = 0;
      api.registerRoute({ method: "GET", path: "counter", handler: () => ({ text: String(++calls) }) });
      api.registerCommand({ name: "/counter", run: () => String(++calls) });
      api.registerTool({ name: api.name, description: "test", inputSchema: { type: "object" }, call: async () => ({content: ""}) });
    }`);
  }
  const h = await boot(a, [], true);
  const post = (route: string, body: object) => fetch(h.server.url + route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    assert.equal(await (await fetch(h.server.url + "plugin/Alpha/counter")).text(), "1");
    const cmd = await post("api/command", { command: "/counter" });
    assert.equal((await cmd.json()).output, "2");
    const switched = await (await post("api/workspace", { path: b })).json();
    assert.ok(switched.tools.some((tool: { name: string }) => tool.name === "Beta"));
    assert.equal((await post("api/plugins", { action: "reload" })).status, 200);
    const state = await (await fetch(h.server.url + "api/state?session=" + h.session.sessionId)).json();
    assert.ok(state.tools.some((tool: { name: string }) => tool.name === "Alpha"));
    assert.ok(state.tools.every((tool: { name: string }) => tool.name !== "Beta"));
  } finally {
    await h.stop();
  }
});

interface Harness {
  server: RunningServer;
  events: any[];
  /** The boot session, so tests can reach its store (history sessions etc.). */
  session: Session;
  stop: () => Promise<void>;
}

async function boot(root: string, turns: MockTurn[], autoApprove: boolean, maxConcurrentTurns?: number): Promise<Harness> {
  const session = new Session({
    workspaceRoot: root,
    settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTurns: 8 },
    rules: emptyRuleSet(),
    provider: new MockProvider(turns),
    model: "mock-1",
    logger,
    approve: async () => "deny",
  });
  await session.init();
  const launch = () => startServer({
    session,
    logger,
    // 与 serve.ts 一致：服务端要能新建会话，也要能从磁盘恢复历史会话。
    makeSession: async (workspaceRoot?: string, resume?: { sessionId: string; resumeMessages: any[] }) =>
      new Session({
        workspaceRoot: workspaceRoot ?? root,
        sessionId: resume?.sessionId,
        resumeMessages: resume?.resumeMessages,
        settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTurns: 8 },
        rules: emptyRuleSet(),
        provider: new MockProvider(turns),
        model: "mock-1",
        logger,
        approve: async () => "deny",
      }),
    port: 0,
    providerId: "mock",
    autoApprove,
    maxConcurrentTurns,
  });

  let server = await launch();
  const controller = new AbortController();
  // 首次连接加重试：并行跑大量测试文件时，Windows 上偶发 "fetch failed"
  // （端口刚 listen 就绪、客户端立刻连），那是环境抖动，不是被测逻辑的问题。
  let res: Response | null = null;
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      res = await fetch(server.url + "api/events", { signal: controller.signal });
      break;
    } catch (err) {
      if (Date.now() > deadline) {
        await server.close();
        throw err;
      }
      // 系统随机端口偶尔会命中 fetch 禁用的端口，原地址重试无效。
      if (err instanceof Error && err.cause instanceof Error && err.cause.message === "bad port") {
        await server.close();
        server = await launch();
        continue;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  if (res.status !== 200) await server.close();
  assert.equal(res.status, 200);
  const events: any[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)));
          }
        }
      }
    } catch {
      /* aborted on teardown */
    }
  })();

  return {
    server,
    events,
    session,
    stop: async () => {
      controller.abort();
      await server.close();
    },
  };
}

async function waitFor(events: any[], predicate: (e: any) => boolean, label: string, timeoutMs = 5000): Promise<any> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const hit = events.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out waiting for " + label + " (got " + events.map((e) => e.type).join(",") + ")");
}

test("server: SSE reports queued, running and completed background work after turn end", async () => {
  const root = await tempWorkspace();
  const h = await boot(root, [
    { toolCalls: [{ name: "Bash", input: { command: 'node -e "console.log(12345)"', run_in_background: true } }] },
    { text: "submitted", stopReason: "end_turn" },
  ], true);
  const previous = process.env.HARNESS_MIN_FREE_MEMORY_MB;
  try {
    process.env.HARNESS_MIN_FREE_MEMORY_MB = String(Math.ceil(os.totalmem() / 2 ** 20) + 1);
    const res = await fetch(h.server.url + "api/message", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "go" }),
    });
    assert.equal(res.status, 202);
    const event = (status: string) => waitFor(h.events, e => e.type === "jobs" &&
      e.sessionId === h.session.sessionId && e.jobs[0]?.status === status, status, 12_000);
    await waitFor(h.events, e => e.type === "turn_end", "turn_end");
    assert.match((await event("queued")).jobs[0].waitReason, /可用内存/);
    process.env.HARNESS_MIN_FREE_MEMORY_MB = "1";
    const running = await event("running");
    const done = await event("done");
    assert.equal(running.jobs[0].id, done.jobs[0].id);
    assert.match(done.jobs[0].outputTail, /12345/);
  } finally {
    await h.stop();
    if (previous === undefined) delete process.env.HARNESS_MIN_FREE_MEMORY_MB;
    else process.env.HARNESS_MIN_FREE_MEMORY_MB = previous;
  }
});

test("server: state endpoint and a full turn over SSE", async () => {
  const root = await tempWorkspace();
  const h = await boot(
    root,
    [
      { text: "looking", toolCalls: [{ name: "Glob", input: { pattern: "*.md" } }] },
      { text: "finished", stopReason: "end_turn" },
    ],
    true,
  );
  try {
    const state = await (await fetch(h.server.url + "api/state")).json();
    assert.equal(state.provider, "mock");
    assert.equal(state.mode, "default");
    assert.ok(state.tools.some((t: any) => t.name === "Write"));

    const post = await fetch(h.server.url + "api/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "go" }),
    });
    assert.equal(post.status, 202);

    await waitFor(h.events, (e) => e.type === "turn_end", "turn_end");
    assert.ok(h.events.some((e) => e.type === "tool_end" && e.name === "Glob"));
    assert.ok(h.events.some((e) => e.type === "text_delta" && e.sessionId === h.session.sessionId));
    const end = h.events.find((e) => e.type === "turn_end");
    assert.equal(end.state.messages.length >= 4, true);
  } finally {
    await h.stop();
  }
});

test("server: cancelling queued turns and approvals frees capacity without executing cancelled work", async t => {
  const h = await boot(await tempWorkspace(), [
    { toolCalls: [{ name: "Write", input: { file_path: "pending.txt", content: "test" } }] },
    { text: "done" },
  ], false, 1);
  t.after(h.stop);
  const post = (route: string, body: object) => fetch(h.server.url + "api/" + route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const a = h.session.sessionId;
  const b = (await (await post("sessions", { action: "new" })).json()).sessionId;
  const c = (await (await post("sessions", { action: "new" })).json()).sessionId;
  const message = (session: string) => post("message", { text: "go", session });
  assert.equal((await (await message(a)).json()).queued, false);
  const first = await waitFor(h.events, e => e.type === "permission_request" && e.sessionId === a, "approval A");
  assert.equal((await (await message(b)).json()).queued, true);
  assert.equal((await (await message(c)).json()).queued, true);
  assert.equal((await message(b)).status, 409);
  assert.equal((await post("command", { session: b, command: "compact" })).status, 409);
  const state = await (await fetch(h.server.url + "api/state?session=" + b)).json();
  assert.equal(state.queued, true);
  await post("cancel", { session: b });
  const end = await waitFor(h.events, e => e.type === "turn_end" && e.sessionId === b, "cancel B");
  assert.equal(end.state.messages.length, 0);
  assert.equal(end.state.running, false);
  assert.ok(!h.events.some(e => e.type === "turn_start" && e.sessionId !== a));
  await post("cancel", { session: a });
  await waitFor(h.events, e => e.type === "permission_resolved" && e.id === first.id && e.decision === "deny", "cancel A");
  await waitFor(h.events, e => e.type === "permission_request" && e.sessionId === c, "approval C");
  assert.ok(!h.events.some(e => e.type === "turn_start" && e.sessionId === b));
});

test("server: simultaneous streams keep their session IDs even when deltas interleave", async t => {
  const h = await boot(await tempWorkspace(), [], true, 2);
  t.after(h.stop);
  const post = (route: string, body: object) => fetch(h.server.url + "api/" + route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const ids = [h.session.sessionId, (await (await post("sessions", { action: "new" })).json()).sessionId];
  let ready!: () => void;
  const both = new Promise<void>(resolve => { ready = resolve; });
  let count = 0;
  t.mock.method(Session.prototype, "send", async function* (this: Session) {
    if (++count === 2) ready();
    await both;
    yield { type: "thinking_delta", text: this.sessionId };
    yield { type: "text_delta", text: this.sessionId };
    yield { type: "text_delta", text: "!" };
  });
  await Promise.all(ids.map(session => post("message", { session, text: "test" })));
  for (const id of ids) {
    await waitFor(h.events, e => e.type === "turn_end" && e.sessionId === id, "end");
    const content = (type: string) => h.events.filter(e => e.type === type && e.sessionId === id).map(e => e.text).join("");
    assert.equal(content("thinking_delta"), id);
    assert.equal(content("text_delta"), id + "!");
  }
});

test("server: reconnect restores outstanding approvals from other sessions and clears resolved ones", async t => {
  const h = await boot(await tempWorkspace(), [
    { toolCalls: [{ name: "Write", input: { file_path: "review.txt", content: "ok" } }] },
    { text: "done" },
  ], false);
  t.after(h.stop);
  const post = (route: string, body: object) => fetch(h.server.url + "api/" + route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const reconnect = async () => {
    const res = await fetch(h.server.url + "api/events", { signal: AbortSignal.timeout(4000) });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error("missing state on reconnect");
        buffer += value;
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const event = JSON.parse(line.slice(6));
          if (event.type === "state") return event;
        }
      }
    } finally {
      await reader.cancel();
    }
  };
  await post("message", { text: "go" });
  const perm = await waitFor(h.events, e => e.type === "permission_request", "approval");
  const other = await (await post("sessions", { action: "new" })).json();
  const resumed = await reconnect();
  assert.equal(resumed.state.sessionId, other.sessionId);
  assert.deepEqual(resumed.pendingApprovals, [perm]);
  await post("permission", { id: perm.id, decision: "deny" });
  assert.deepEqual((await reconnect()).pendingApprovals, []);
});

function approvalClient(h: Harness) {
  const post = (route: string, body: object) => fetch(h.server.url + "api/" + route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  let cursor = 0;
  const next = async (type: string) => {
    const event = await waitFor(h.events, (e) => e.type === type && h.events.indexOf(e) >= cursor, type);
    cursor = h.events.indexOf(event) + 1;
    return event;
  };
  return { post, next };
}

test("server: external memory review shows exact pending data, -y cannot grant it or reuse approval", async t => {
  const root = await tempWorkspace();
  const previous = process.env.HARNESS_HOME;
  const home = await tempWorkspace();
  process.env.HARNESS_HOME = home;
  const file = path.join(root, ".harness", "memory.md");
  await mkdir(path.dirname(file));
  await writeFile(file, "- external fact 4321\n");
  const call = { toolCalls: [{ name: "Memory", input: { action: "review" } }] };
  const h = await boot(root, [call, { text: "done" }, call, { text: "done" }], true);
  t.after(async () => {
    await h.stop();
    if (previous === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = previous;
    const { rm } = await import("node:fs/promises");
    for (const folder of [root, home]) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  });
  const { post, next } = approvalClient(h);
  await post("message", { text: "review" });
  const notice = await next("notice");
  assert.match(notice.text, /记忆/);
  const first = await next("permission_request");
  assert.equal(first.decision.canRemember, false);
  assert.match(first.decision.message, /external fact 4321/);
  await post("permission", { id: first.id, decision: "deny" });
  await next("turn_end");
  assert.equal(await readFile(file, "utf8"), "- external fact 4321\n");
  await post("message", { text: "review again" });
  const second = await next("permission_request");
  await post("permission", { id: second.id, decision: "allow" });
  assert.equal((await next("turn_end")).state.sessionGrants, 0);
  assert.match(await readFile(file, "utf8"), /\[manual\] external fact 4321/);
});

test("server: task and session approvals expire at different boundaries and never store the input in the journal", async t => {
  const root = await tempWorkspace();
  const call = { toolCalls: [{ name: "Bash", input: { command: "node --version" } }] };
  const end = { text: "done" };
  const h = await boot(root, [call, call, end, call, end, call, end, call, end], false);
  t.after(h.stop);
  const { post, next } = approvalClient(h);
  const send = () => post("message", { text: "version" });
  await send();
  const task = await next("permission_request");
  assert.equal(task.decision.canRemember, true);
  await post("permission", { id: task.id, decision: "task" });
  const first = (await next("turn_end")).state;
  assert.equal(first.sessionGrants, 0);
  assert.equal(first.permissionHistory.at(-1).reason, "task_grant");
  assert.deepEqual(h.events.filter(e => e.type === "tool_end").map(e => e.result.metadata?.exitCode), [0, 0]);
  await send();
  const session = await next("permission_request");
  await post("permission", { id: session.id, decision: "always" });
  assert.equal((await next("turn_end")).state.sessionGrants, 1);
  await send();
  const third = (await next("turn_end")).state;
  assert.equal(third.permissionHistory.at(-1).reason, "session_grant");
  assert.doesNotMatch(JSON.stringify(third.permissionHistory), /node --version/);
  await post("settings", { revoke: true });
  await send();
  const again = await next("permission_request");
  await post("permission", { id: again.id, decision: "deny" });
  assert.equal((await next("turn_end")).state.sessionGrants, 0);
  assert.equal(h.events.filter(e => e.type === "permission_request").length, 3);
});

test("server: changing rules invalidates a pending request and a prior approval in the same batch", async t => {
  const root = await tempWorkspace();
  const files = ["first.txt", "second.txt"];
  const h = await boot(root, [{ toolCalls: files.map(file_path => ({ name: "Write", input: { file_path, content: "test" } })) }], false);
  t.after(h.stop);
  const { post, next } = approvalClient(h);
  await post("message", { text: "write both" });
  const first = await next("permission_request");
  await post("permission", { id: first.id, decision: "always" });
  const second = await next("permission_request");
  assert.equal(h.session.approvals.size, 1);
  assert.equal((await post("rules", { session: h.session.sessionId, deny: ["Write"] })).status, 200);
  assert.equal((await post("permission", { id: second.id, decision: "allow" })).status, 404);
  const state = (await next("turn_end")).state;
  assert.equal(state.sessionGrants, 0);
  assert.ok(state.permissionHistory.some((r: {reason: string}) => r.reason === "permission_changed"));
  assert.ok(state.permissionHistory.some((r: {reason: string}) => r.reason === "approval_expired"));
  for (const file of files) await assert.rejects(readFile(path.join(root, file)), { code: "ENOENT" });
});

test("server: -y cannot automatically grant or remember a rule prompt; never rejects it without prompting", async t => {
  const root = await tempWorkspace();
  const call = { toolCalls: [{ name: "Write", input: { file_path: "confirm.txt", content: "test" } }] };
  const h = await boot(root, [call, { text: "done" }, call, { text: "done" }], true);
  t.after(h.stop);
  const { post, next } = approvalClient(h);
  await post("rules", { ask: ["Write(confirm.txt)"], allow: ["Write"] });
  await post("message", { text: "write" });
  const request = await next("permission_request");
  assert.equal(request.decision.reason, "rule_ask");
  assert.equal(request.decision.canRemember, false);
  await post("permission", { id: request.id, decision: "always" });
  assert.equal((await next("turn_end")).state.sessionGrants, 0);
  assert.equal(await readFile(path.join(root, "confirm.txt"), "utf8"), "test");
  await post("settings", { approvalPolicy: "never", autoApproveEdits: true });
  await post("message", { text: "repeat" });
  const state = (await next("turn_end")).state;
  assert.equal(state.permissionHistory.at(-1).reason, "mode_dont_ask");
  assert.equal(h.events.filter(e => e.type === "permission_request").length, 1);
});

test("server: permission request round-trip (allow)", async () => {
  const root = await tempWorkspace();
  const h = await boot(
    root,
    [
      { text: "writing", toolCalls: [{ name: "Write", input: { file_path: "a.txt", content: "ok" } }] },
      { text: "done", stopReason: "end_turn" },
    ],
    false,
  );
  try {
    await fetch(h.server.url + "api/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "write a file" }),
    });

    const perm = await waitFor(h.events, (e) => e.type === "permission_request", "permission_request");
    assert.equal(perm.toolName, "Write");
    assert.equal(perm.decision.behavior, "ask");

    const answer = await fetch(h.server.url + "api/permission", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: perm.id, decision: "allow" }),
    });
    assert.equal(answer.status, 200);

    await waitFor(h.events, (e) => e.type === "turn_end", "turn_end after allow");
    const toolEnd = h.events.find((e) => e.type === "tool_end");
    assert.ok(toolEnd && !toolEnd.result.isError, "tool should have run");
  } finally {
    await h.stop();
  }
});

test("server: permission request round-trip (deny keeps the loop alive)", async () => {
  const root = await tempWorkspace();
  const h = await boot(
    root,
    [
      { text: "writing", toolCalls: [{ name: "Write", input: { file_path: "b.txt", content: "no" } }] },
      { text: "understood", stopReason: "end_turn" },
    ],
    false,
  );
  try {
    await fetch(h.server.url + "api/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "write" }),
    });
    const perm = await waitFor(h.events, (e) => e.type === "permission_request", "permission_request");
    await fetch(h.server.url + "api/permission", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: perm.id, decision: "deny" }),
    });
    await waitFor(h.events, (e) => e.type === "turn_end", "turn_end after deny");
    const toolEnd = h.events.find((e) => e.type === "tool_end");
    assert.ok(toolEnd && toolEnd.result.isError);
    assert.match(toolEnd.result.content, /Permission denied/);
  } finally {
    await h.stop();
  }
});

test("server: settings and command routes mutate the session", async () => {
  const root = await tempWorkspace();
  const h = await boot(root, [{ text: "hi", stopReason: "end_turn" }], true);
  try {
    await fetch(h.server.url + "api/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "plan", sandbox: "read-only" }),
    });
    const state = await (await fetch(h.server.url + "api/state")).json();
    assert.equal(state.mode, "plan");
    assert.equal(state.sandbox, "read-only");

    const bad = await fetch(h.server.url + "api/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "nonsense" }),
    });
    assert.equal(bad.status, 400);
  } finally {
    await h.stop();
  }
});

test("server: rejects cross-origin mutations", async () => {
  const root = await tempWorkspace();
  const h = await boot(root, [{ text: "hi", stopReason: "end_turn" }], true);
  try {
    const res = await fetch(h.server.url + "api/message", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ text: "hi" }),
    });
    assert.equal(res.status, 403);
  } finally {
    await h.stop();
  }
});

test("server: deleting a running session leaves no transcript behind", async () => {
  const root = await tempWorkspace();
  // 一轮里持续产出增量，制造"删除时回合仍在跑"的窗口
  const slow = {
    id: "mock",
    model: "mock-1",
    async *stream() {
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 10));
        yield { type: "text_delta", text: "x" };
      }
      yield {
        type: "done",
        message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
      };
    },
  };
  const session = new Session({
    workspaceRoot: root,
    settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTurns: 4 },
    rules: emptyRuleSet(),
    provider: slow as never,
    model: "mock-1",
    logger,
    approve: async () => "allow",
  });
  await session.init();
  const server = await startServer({
    session,
    logger,
    makeSession: async (workspaceRoot?: string) =>
      new Session({
        workspaceRoot: workspaceRoot ?? root,
        settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTurns: 4 },
        rules: emptyRuleSet(),
        provider: new MockProvider([]),
        model: "mock-1",
        logger,
        approve: async () => "deny",
      }),
    port: 0,
    providerId: "mock",
    autoApprove: true,
  });
  try {
    const base = server.url;
    const other = await (
      await fetch(base + "api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "new" }),
      })
    ).json();
    assert.ok(other.sessionId);

    // 让活动会话开始跑，然后在回合进行中删除它
    await fetch(base + "api/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "go", session: session.sessionId }),
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 60));

    const removed = await (
      await fetch(base + "api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "delete", id: session.sessionId }),
      })
    ).json();
    assert.equal(removed.sessions.some((x: any) => x.id === session.sessionId), false);

    // 关键断言：等过落盘队列可能完成的时间窗，文件不能"复活"
    await new Promise((r) => setTimeout(r, 400));
    const still = await (
      await fetch(base + "api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "activate", id: session.sessionId }),
      })
    ).json();
    assert.ok(still.error, "deleted session must not be reloadable from disk");
  } finally {
    await server.close();
  }
});

test("server: closing while a turn runs flushes the transcript to disk", async () => {
  const root = await tempWorkspace();
  const slow = {
    id: "mock",
    model: "mock-1",
    async *stream() {
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 10));
        yield { type: "text_delta", text: "x" };
      }
      yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "final" }], stopReason: "end_turn" } };
    },
  };
  const session = new Session({
    workspaceRoot: root,
    settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTurns: 4 },
    rules: emptyRuleSet(),
    provider: slow as never,
    model: "mock-1",
    logger,
    approve: async () => "allow",
  });
  await session.init();
  const server = await startServer({ session, logger, port: 0, providerId: "mock", autoApprove: true });

  // 回合开始但不等它跑完
  void fetch(server.url + "api/message", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "hello", session: session.sessionId }),
  }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 150));

  await server.close();

  const dir = path.join(root, ".harness", "sessions");
  const files = await readdir(dir);
  const target = files.find((f: string) => f.startsWith(session.sessionId));
  assert.ok(target, "transcript file exists after close");
  const raw = await readFile(path.join(dir, target), "utf8");
  assert.match(raw, /hello/, "the user message reached disk");
  assert.ok(raw.length > 0, "transcript is not empty");
});

test("server: sessions from another workspace can be opened and deleted", async () => {
  // 复现：列表来自"当前会话的 store"，而切换/删除曾用"启动时那个 store"——
  // 切到别的 workspace 后，历史会话显示得出来，点开却 no such session、也删不掉。
  const rootA = await tempWorkspace();
  const rootB = await tempWorkspace();
  const mk = (root: string, turns: MockTurn[]) =>
    new Session({
      workspaceRoot: root,
      settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTurns: 4 },
      rules: emptyRuleSet(),
      provider: new MockProvider(turns),
      model: "mock-1",
      logger,
      approve: async () => "deny",
    });

  const a = await mk(rootA, []);
  await a.init();
  // B 里先写一个"历史遗留"会话（只在磁盘上）
  const legacy = await mk(rootB, []);
  await legacy.init();
  await legacy.store.append(legacy.sessionId, { role: "user", content: [{ type: "text", text: "旧会话" }] });

  const server = await startServer({
    session: a,
    logger,
    makeSession: async (workspaceRoot?: string, resume?: { sessionId: string; resumeMessages: any[] }) => {
      const s = new Session({
        workspaceRoot: workspaceRoot ?? rootA,
        sessionId: resume?.sessionId,
        resumeMessages: resume?.resumeMessages,
        settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTurns: 4 },
        rules: emptyRuleSet(),
        provider: new MockProvider([]),
        model: "mock-1",
        logger,
        approve: async () => "deny",
      });
      return s;
    },
    port: 0,
    providerId: "mock",
    autoApprove: true,
  });
  try {
    const base = server.url;
    const post = (body: object) =>
      fetch(base + "api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    // 真的切到 B 工作区（new 只会沿用当前 workspace，切不过去）
    const switched = await (
      await fetch(base + "api/workspace", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: rootB }),
      })
    ).json();
    assert.ok(switched.workspace, "workspace switched");

    const opened = await (await post({ action: "activate", id: legacy.sessionId })).json();
    assert.equal(opened.error, undefined, "legacy session in the other workspace must open: " + JSON.stringify(opened));
    assert.equal(opened.sessionId, legacy.sessionId);

    const removed = await (await post({ action: "delete", id: legacy.sessionId })).json();
    assert.equal(removed.error, undefined, "and must be deletable: " + JSON.stringify(removed));
    assert.equal(removed.sessions.some((x: any) => x.id === legacy.sessionId), false);
  } finally {
    await server.close();
  }
});

test("server: new, fork and delete sessions", async () => {
  const root = await tempWorkspace();
  const mk = () =>
    new Session({
      workspaceRoot: root,
      settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTurns: 8 },
      rules: emptyRuleSet(),
      provider: new MockProvider([{ text: "second", stopReason: "end_turn" }]),
      model: "mock-1",
      logger,
      approve: async () => "allow",
    });

  const session = new Session({
    workspaceRoot: root,
    settings: { permissionMode: "default", sandboxMode: "workspace-write", maxTurns: 8 },
    rules: emptyRuleSet(),
    provider: new MockProvider([{ text: "first", stopReason: "end_turn" }]),
    model: "mock-1",
    logger,
    approve: async () => "allow",
  });
  await session.init();

  const server = await startServer({
    session,
    makeSession: async () => mk(),
    logger,
    port: 0,
    providerId: "mock",
    autoApprove: true,
  });

  try {
    const base = server.url;
    await fetch(base + "api/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    await new Promise((r) => setTimeout(r, 300));
    const s1 = await (await fetch(base + "api/state")).json();
    assert.equal(s1.messages.length > 0, true);

    // Fork first: it duplicates the ACTIVE session.
    const forked = await (
      await fetch(base + "api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "fork" }),
      })
    ).json();
    assert.ok(forked.messages.length > 0, "fork carries the transcript");
    assert.notEqual(forked.sessionId, s1.sessionId);

    // New session: independent, empty transcript.
    const created = await (
      await fetch(base + "api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "new" }),
      })
    ).json();
    assert.notEqual(created.sessionId, forked.sessionId);
    assert.equal(created.messages.length, 0);
    assert.equal(created.sessions.length, 3);

    const afterDelete = await (
      await fetch(base + "api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "delete", id: created.sessionId }),
      })
    ).json();
    assert.equal(afterDelete.sessions.some((s: any) => s.id === created.sessionId), false);

    const back = await (
      await fetch(base + "api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "activate", id: s1.sessionId }),
      })
    ).json();
    assert.equal(back.sessionId, s1.sessionId);
    assert.equal(back.messages.length > 0, true);
  } finally {
    await server.close();
  }
});

test("server: workspace file API stays inside the workspace", async () => {
  const root = await tempWorkspace();
  await writeFile(path.join(root, "hello.txt"), "hi", "utf8");
  const h = await boot(root, [{ text: "ok", stopReason: "end_turn" }], true);
  try {
    const dir = await (await fetch(h.server.url + "api/files")).json();
    assert.ok(dir.entries.some((e: any) => e.name === "hello.txt"));
    const file = await (await fetch(h.server.url + "api/file?path=hello.txt")).json();
    assert.equal(file.content, "hi");
    const escape = await fetch(h.server.url + "api/file?path=../../etc/passwd");
    assert.notEqual(escape.status, 200);
  } finally {
    await h.stop();
  }
});

test("server: POST /api/config returns the same shape as GET (active/workspace)", async () => {
  const root = await tempWorkspace();
  const h = await boot(root, [{ text: "hi" }], true);
  try {
    const get = await (await fetch(h.server.url + "api/config")).json();
    assert.ok(get.active, "GET must expose active");
    assert.ok(get.workspace, "GET must expose workspace");

    const res = await fetch(h.server.url + "api/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: "workspace", provider: "mock", model: "mock-1", maxTurns: 12 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    // 前端保存后会直接拿 config 重渲染；少了 active 就会抛错并把表单清空。
    assert.ok(body.config, "POST must return config");
    assert.deepEqual(Object.keys(body.config).sort(), Object.keys(get).sort(), "POST config shape must match GET");
    assert.ok(body.config.active && body.config.active.model, "POST config must include active");
    assert.equal(body.config.behavior.maxTurns, 12, "the patch must be applied");
  } finally {
    await h.stop();
  }
});


test("server: deleting or switching to a disk-only session works", async () => {
  const root = await tempWorkspace();
  const h = await boot(root, [{ text: "hi" }], true);
  try {
    // 造两个"只在磁盘上"的历史会话
    const store = h.session.store;
    for (const id of ["hist-one", "hist-two"]) {
      await store.create({
        id,
        createdAt: new Date().toISOString(),
        cwd: root,
        workspaceRoot: root,
        model: "mock-1",
        provider: "mock",
        permissionMode: "default",
        sandboxMode: "workspace-write",
      });
      await store.append(id, { role: "user", content: [{ type: "text", text: "历史 " + id }] });
    }

    // 1) 切到历史会话：以前会 404，现在应当从磁盘恢复并注册
    const activate = await fetch(h.server.url + "api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "activate", id: "hist-one" }),
    });
    assert.equal(activate.status, 200, "history session must be resumable from the UI");
    const state = await activate.json();
    assert.equal(state.sessionId, "hist-one");
    assert.ok(state.messages.length > 0, "the resumed transcript must be loaded");

    // 2) 删除一个磁盘会话：以前因为"只数活动会话"会误判成最后一个而 400
    const del = await fetch(h.server.url + "api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete", id: "hist-two" }),
    });
    assert.equal(del.status, 200, "deleting a disk-only session must work");
    assert.equal((await (await fetch(h.server.url + "api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "activate", id: "hist-two" }),
    })).json()).error !== undefined, true, "the deleted one is gone");
  } finally {
    await h.stop();
  }
});



test("server: deleting an active session removes its transcript from its own workspace", async () => {
  const first = await tempWorkspace();
  const second = await tempWorkspace();
  const h = await boot(first, [], true);
  const post = (route: string, body: object) => fetch(h.server.url + route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const switched = await post("api/workspace", { path: second });
    assert.equal(switched.status, 200);
    const { sessionId } = await switched.json();
    const { SessionStore } = await import("../src/session/store.ts");
    const otherStore = new SessionStore(path.join(second, ".harness", "sessions"));
    assert.ok((await otherStore.ids()).includes(sessionId));
    const response = await post("api/sessions", { action: "delete", id: sessionId });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).sessionId, h.session.sessionId);
    assert.equal((await otherStore.ids()).includes(sessionId), false);
  } finally {
    await h.stop();
  }
});


test("server: deleting a session rejects concurrent sends and session actions", async (t) => {
  const h = await boot(await tempWorkspace(), [], true);
  const post = (route: string, body: object) => fetch(h.server.url + route, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  let deleting: Promise<Response> | undefined;
  try {
    assert.equal((await post("api/sessions", { action: "new" })).status, 200);
    const originalIds = h.session.store.ids.bind(h.session.store);
    t.mock.method(h.session.store, "ids", async () => {
      enter();
      await released;
      return originalIds();
    });
    const id = h.session.sessionId;
    deleting = post("api/sessions", { action: "delete", id });
    await Promise.race([entered, deleting.then(() => assert.fail("deletion did not reach the store"))]);
    assert.equal((await post("api/message", { text: "go", session: id })).status, 409);
    assert.equal((await post("api/command", { command: "compact", session: id })).status, 409);
    assert.equal((await post("api/sessions", { action: "activate", id })).status, 409);
    release();
    assert.equal((await deleting).status, 200);
    assert.equal((await originalIds()).includes(id), false);
  } finally {
    release();
    await deleting?.catch(() => {});
    await h.stop();
  }
});
