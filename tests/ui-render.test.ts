import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

// The UI loads render.js as a classic script. Exercise the grouping logic without DOM dependencies.
const source = readFileSync(new URL("../src/server/ui/render.js", import.meta.url), "utf8");
const { groupTurns, splitTurn } = runInNewContext(source + "\n;({ groupTurns, splitTurn })");

test("UI settings: an untouched automatic window is omitted and an intentional reset sends zero", () => {
  const script = readFileSync(new URL("../src/server/ui/settings.js", import.meta.url), "utf8");
  const window = { value: "1000000", dataset: {} as Record<string, string> };
  const count = { value: "3", dataset: {} as Record<string, string> };
  const budget = { value: "120000", dataset: {} as Record<string, string> };
  assert.doesNotMatch(script, /cfgBudget|工作预算/);
  const collect = runInNewContext(script + "\n;collectSettings", {
    appConfig: { session: "a" }, document: { querySelectorAll: () => [] },
    $: (id: string) => id === "cfgWindow" ? window : id === "cfgMaxDelegations" ? count : id === "cfgTaskTokens" ? budget : { value: "" },
  });
  assert.ok(!Object.hasOwn(collect(), "contextWindow"));
  assert.ok(!Object.hasOwn(collect(), "contextBudget"));
  assert.ok(!Object.hasOwn(collect(), "taskTokenBudget"));
  assert.ok(!Object.hasOwn(collect(), "maxDelegations"));
  count.dataset.edited = budget.dataset.edited = "1";
  assert.equal(collect().maxDelegations, 3);
  assert.equal(collect().taskTokenBudget, 120000);
  budget.value = "";
  assert.equal(collect().taskTokenBudget, 0);
  window.dataset.edited = "true";
  assert.equal(collect().contextWindow, 1_000_000);
  window.value = "";
  assert.equal(collect().contextWindow, 0);
});

test("UI jobs: display queue reason and cancel using the displayed session and job ID", async () => {
  const labels: string[] = [];
  let click!: () => Promise<void>;
  let sent: unknown;
  const el = (_tag?: string, _cls?: string, label?: string) => {
    if (label) labels.push(label);
    return { appendChild() {} };
  };
  const render = runInNewContext(source + "\n;renderJobsPanel", {
    el,
    button: (_cls: string, label: string, fn: typeof click) => { labels.push(label); click = fn; },
    fetch: async (url: string, req: { body: string }) => {
      assert.equal(url, "/api/jobs");
      sent = JSON.parse(req.body);
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  render(el(), "session-a", [{ id: "job_1", status: "queued", command: "npm test", waitReason: "会话后台任务已达上限 3" }]);
  assert.deepEqual(labels, ["排队中", "job_1 · npm test", "取消排队", "会话后台任务已达上限 3"]);
  await click();
  assert.deepEqual(sent, { action: "kill", id: "job_1", session: "session-a" });
});

test("UI foreground handoff confirms the command and ignores stale sessions", async () => {
  const state = { sessionId: "first" };
  const sent: unknown[] = [];
  let confirm!: { text: string; onOk: () => Promise<void> };
  const labels: string[] = [];
  const box = { replaceChildren() {}, appendChild() {}, classList: { toggle() {} } };
  let click!: () => void;
  const render = runInNewContext(source + "\n;renderForegroundActions", {
    state, $: () => box, el: (_tag: string, _cls: string, label: string) => labels.push(label),
    button: (_: string, label: string, fn: () => void) => {
      if (label === "转到后台") click = fn;
      return { remove() {} };
    },
    confirmDialog: (data: typeof confirm) => { confirm = data; },
    fetch: async (_: string, req: { body: string }) => {
      sent.push(JSON.parse(req.body));
      return { ok: false, json: async () => ({ error: "已达上限" }) };
    },
  });
  render("first", [{ id: "run-a", command: "npm test" }]);
  click();
  assert.match(confirm.text, /超时[\s\S]*npm test/);
  state.sessionId = "second";
  await confirm.onOk();
  assert.equal(sent.length, 0);
  state.sessionId = "first";
  click();
  await Promise.all([confirm.onOk(), confirm.onOk()]);
  assert.deepEqual(sent, [{ action: "background", session: "first", id: "run-a" }]);
  assert.deepEqual(labels, ["已达上限"]);
});

test("UI approvals: uncertain retries warn of duplicate effects and focus denial", () => {
  const script = readFileSync(new URL("../src/server/ui/permission.js", import.meta.url), "utf8");
  const elements: Record<string, any> = {};
  let focused = "";
  const show = runInNewContext(script + "\n;showPermission", {
    $: (id: string) => elements[id] ??= { classList: { remove() {} }, focus() { focused = id; } },
    permissionReasonText: () => "generic approval",
  });
  show({ id: "retry", toolName: "CreateTicket", decision: {
    reason: "uncertain_retry", canRemember: false, message: "重试可能重复写入",
  } });
  assert.match(elements.permTitle.textContent, /确认重试/);
  assert.match(elements.permReason.textContent, /重复写入/);
  assert.equal(elements.taskBtn.hidden, true);
  assert.equal(elements.alwaysBtn.hidden, true);
  assert.equal(focused, "denyBtn");
});

test("UI approvals: delayed acknowledgements and cancellations leave other sessions visible", async () => {
  const script = readFileSync(new URL("../src/server/ui/permission.js", import.meta.url), "utf8");
  let delivered = false;
  const ui = runInNewContext(script + "\n;({ showPermission, hidePermission, syncPermissions, answer, current: () => pendingPerm })", {
    state: { sessionId: "a" },
    $: () => ({ classList: { add() {}, remove() {} }, focus() {} }),
    permissionReasonText: () => "",
    fetch: async () => ({ ok: delivered }),
    notice: () => {},
  });
  for (const id of ["a", "b", "c"]) ui.showPermission({ id, sessionId: id, decision: {} });
  await ui.answer("deny");
  assert.equal(ui.current(), "a");
  delivered = true;
  await ui.answer("deny");
  assert.equal(ui.current(), "b");
  ui.hidePermission("a");
  ui.hidePermission("c");
  assert.equal(ui.current(), "b");
  ui.hidePermission("b");
  assert.equal(ui.current(), null);
  const pending = { id: "d", decision: {} };
  ui.syncPermissions([pending]);
  ui.showPermission(pending);
  assert.equal(ui.current(), "d");
  ui.syncPermissions([]);
  assert.equal(ui.current(), null);
});

test("UI turns: an image-only prompt starts a separate turn while tool results stay attached", () => {
  const first = { role: "user", content: [{ type: "text", text: "first" }] };
  const image = { role: "user", content: [{ type: "image", data: "AA==", mediaType: "image/png" }] };
  const result = { role: "user", content: [{ type: "tool_result", toolUseId: "read" }] };
  const turns = groupTurns([first, image, result]);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].user, image);
  assert.equal(turns[1].items.length, 1);
  assert.equal(turns[1].items[0], result);
});

test("UI turns: the final reply keeps its thinking in the collapsible process", () => {
  const thinking = { type: "thinking", text: "reasoning" };
  const answer = { type: "text", text: "answer" };
  const { process, finalText } = splitTurn([{ role: "assistant", content: [thinking, answer] }]);
  assert.equal(finalText, answer.text);
  assert.equal(process.length, 1);
  assert.equal(process[0].content.length, 1);
  assert.equal(process[0].content[0], thinking);
});
