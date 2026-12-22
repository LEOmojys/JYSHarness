/** 两个历史版本在临时仓库实际合并。只检查文本，不执行来自上游或模型的 Python。 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { runWorktree } from "../src/cli/worktree.ts";
import { loadSettings } from "../src/core/config.ts";
import { createProvider } from "../src/providers/index.ts";
import type { Sample } from "./review-cases.ts";

const dir = "bench/reports/conflict-review";
const stored = process.argv.includes("--stored");
const withRequirements = stored || process.argv.includes("--requirements");
const report = path.join(dir, stored ? "e2e-stored.json" : withRequirements ? "e2e-requirements.json" : "e2e.json");
if (process.argv[2] !== "--live" || existsSync(report)) throw new Error("需要 --live 且不可覆盖已有评测");
const cases: Sample[] = JSON.parse(readFileSync(path.join(dir, "cases.json"), "utf8"));
const sample = cases.find(s => s.id === "ccf6c3cb4/reference")!;
const root = mkdtempSync(path.join(tmpdir(), "jys-live-merge-"));
try {
  const { provider } = createProvider(loadSettings(root));
  assert.notEqual(provider.id, "mock");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Local Test");
  git("config", "user.email", "test@example.com");
  git("config", "core.autocrlf", "false");
  const file = path.join(root, "setup.py");
  function commit(text: string, msg: string) {
    writeFileSync(file, text);
    git("add", "setup.py");
    git("commit", "-qm", msg);
  }
  commit(sample.file.base!, "base");
  git("checkout", "-qb", "pin-pluggy");
  commit(sample.file.theirs, "pin pluggy");
  git("checkout", "-q", "main");
  commit(sample.file.ours, "add wcwidth");
  const start = git("rev-parse", "HEAD");
  const incoming = git("rev-parse", "pin-pluggy");
  git("worktree", "add", "-q", path.join(root, ".harness/worktrees/pin-pluggy"), "pin-pluggy");
  const check = "node -e \"const s=require('fs').readFileSync('setup.py','utf8');if(!s.includes('wcwidth')||!s.includes('pluggy>=0.9,!=0.10,<1.0'))process.exit(1)\"";
  const requirements = withRequirements ? ["保留 wcwidth 运行时依赖", "pluggy 要求至少 0.9，排除 0.10 且低于 1.0"] : [];
  if (stored) {
    assert.equal(await runWorktree(["requirements", "main", "--requirement", requirements[0]], root), 0);
    assert.equal(await runWorktree(["requirements", "pin-pluggy", "--requirement", requirements[1]], root), 0);
  }
  const code = await runWorktree(["merge","pin-pluggy","--resolve-with-agent","--verify","git diff --cached --check","--regression",check,
    ...(stored ? [] : requirements.flatMap(text => ["--requirement", text]))],root);
  const merged = git("rev-parse", "HEAD");
  const result = {
    model: provider.model, source: sample.source, code, start, incoming, merged, requirements,
    matchesReference: readFileSync(file,"utf8").replace(/\r\n/g,"\n") === sample.file.candidate,
    parents: git("show","-s","--format=%P","HEAD"),
    clean: git("status","--porcelain") === "" && !existsSync(path.join(root, ".git/MERGE_HEAD")),
  };
  console.log(result);
  writeFileSync(report, JSON.stringify(result,null,2) + "\n");
  assert.equal(code, 0);
  assert.equal(result.parents, start + " " + incoming);
  assert.ok(result.clean && result.matchesReference);
} finally {
  rmSync(root,{recursive:true,force:true});
}
