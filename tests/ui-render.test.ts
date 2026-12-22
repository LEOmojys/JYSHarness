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
  assert.doesNotMatch(script, /cfgBudget|工作预算/);
  const collect = runInNewContext(script + "\n;collectSettings", {
    appConfig: { session: "a" }, document: { querySelectorAll: () => [] },
    $: (id: string) => id === "cfgWindow" ? window : { value: "" },
  });
  assert.ok(!Object.hasOwn(collect(), "contextWindow"));
  assert.ok(!Object.hasOwn(collect(), "contextBudget"));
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
  assert.deepEqual(labels, ["排队中", "npm test", "取消排队", "会话后台任务已达上限 3"]);
  await click();
  assert.deepEqual(sent, { action: "kill", id: "job_1", session: "session-a" });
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
