import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

// The UI loads render.js as a classic script. Exercise the grouping logic without DOM dependencies.
const source = readFileSync(new URL("../src/server/ui/render.js", import.meta.url), "utf8");
const { groupTurns, splitTurn } = runInNewContext(source + "\n;({ groupTurns, splitTurn })");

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
