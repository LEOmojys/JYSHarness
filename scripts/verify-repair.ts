/** 离线复演历史候选的修复流程。用已有候选模拟编辑，不能用于衡量模型修复成功率。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { runWorktree } from "../src/cli/worktree.ts";
import { generateBehavior } from "../src/core/generateBehavior.ts";
import { getText } from "../src/core/types.ts";
import { MockProvider, type MockTurn } from "../src/providers/mock.ts";
import { cases, dir, isNew, prefix, read, record, tasks } from "./auto-review-inputs.ts";
import { git } from "./review-cases.ts";

assert.equal(process.argv.length, 2, "仅支持无参数离线复演");
for (const sample of cases.filter(s => !isNew(s))) {
  const id = prefix(sample);
  const f = sample.file;
  const root = mkdtempSync(path.join(tmpdir(), "jys-repair-"));
  const run = (...args: string[]) => git(root, args).trim();
  const target = path.join(root, f.path);
  function commit(text: string) {
    writeFileSync(target, text);
    run("add", ".");
    run("commit", "-qm", "snapshot");
  }
  function write(content: string) {
    return [
      { toolCalls: [{ name: "Read", input: { file_path: f.path } }] },
      { toolCalls: [{ name: "Write", input: { file_path: f.path, content } }] },
      { text: "done" },
    ];
  }
  try {
    run("init", "-q", "-b", "main");
    run("config", "user.name", "Local Test");
    run("config", "user.email", "test@example.com");
    run("config", "core.autocrlf", "false");
    mkdirSync(path.dirname(target), { recursive: true });
    mkdirSync(path.join(root, ".jysharness"));
    writeFileSync(path.join(root, ".jysharness/settings.json"), '{"provider":"mock"}');
    commit(f.base!);
    run("checkout", "-qb", "task");
    commit(f.theirs);
    run("checkout", "-q", "main");
    commit(f.ours);
    const parents = run("rev-parse", "HEAD") + " " + run("rev-parse", "task");
    const key = id === "0445d6c3" ? "guided" : "alternative";
    const records = readdirSync(dir).filter(name => name.startsWith(id + "-" + key + "-review-1") && name.endsWith(".json"));
    assert.equal(records.length, 1, "需要唯一的历史审查记录 " + id);
    const saved = read(dir + records[0].slice(0, -5));
    const review = JSON.parse(saved.request.inputs[0]);
    const repaired = review.files[0].candidate;
    const generator = record(id + "-calibrate");
    const drafts: MockTurn[] = [];
    await generateBehavior({
      ...generator,
      async *stream(req) {
        for await (const ev of generator.stream(req)) {
          if (ev.type === "done") {
            assert.equal(ev.message.stopReason, "end_turn");
            drafts.push({ text: getText(ev.message.content) });
          }
          yield ev;
        }
      },
    }, [f], tasks[id]);
    const model = new MockProvider([
      ...drafts,
      ...write(f.candidate),
      ...write(repaired),
      { text: saved.response },
    ]);
    mock.method(MockProvider.prototype, "stream", model.stream.bind(model));
    const code = await runWorktree([
      "merge", "task", "--resolve-with-agent", "--force-merge", "--verify", "git diff --cached --check",
      "--auto-behavior", "--repair-attempts", "1", ...tasks[id].flatMap(text => ["--requirement", text]),
    ], root);
    assert.equal(code, 0, id);
    assert.equal(model.requests.length, drafts.length + 7);
    const feedback = model.requests[drafts.length + 3].messages.at(-1)!.content[0];
    assert.ok(feedback.type === "text");
    const failures = JSON.parse(feedback.text.split("\n").at(-1)!).failures;
    assert.equal(failures[0].path, f.path);
    assert.ok(failures[0].checks.length);
    const reviewed = model.requests.at(-1)!.messages[0].content[0];
    assert.ok(reviewed.type === "text");
    assert.deepEqual(JSON.parse(reviewed.text), review);
    assert.equal(run("show", "-s", "--format=%P", "HEAD"), parents);
    assert.equal(run("show", "HEAD:" + f.path), repaired.trim());
    assert.equal(run("status", "--porcelain"), "");
    assert.ok(!existsSync(path.join(root, ".git", "MERGE_HEAD")));
    console.log(id, key, "复演通过", failures[0].checks.length, "项失败已修复");
  } finally {
    mock.restoreAll();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
