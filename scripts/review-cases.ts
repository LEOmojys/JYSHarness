/** 从真实合并的 Git 三阶段内容重放单文件审查。只读上游对象，不执行外部源码。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { captureConflicts, stagedCandidate, type ReviewFile } from "../src/core/conflictReview.ts";
import type { ReviewSource } from "../src/core/reviewDependencies.ts";

export interface Sample {
  id: string;
  source: string;
  expected: "pass" | "manual";
  rule: string;
  file: ReviewFile;
  blocked?: string;
}

export function git(cwd: string, args: string[], input?: string, status = 0) {
  const r = spawnSync("git", args, { cwd, input, encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, status, String(r.error ?? r.stderr ?? args[0]));
  return r.stdout.replace(/\r\n/g, "\n");
}

export function edit(text: string, old: string, replacement: string) {
  assert.equal(text.split(old).length, 2, "expected a single occurrence of " + old);
  return text.replace(old, replacement);
}

// 离线复算优先使用已归档的同一提交。准备新样本时仍从 Git 取原文。
export function axiosSource(revision: string, file: string, offline: boolean) {
  const archive = "bench/reports/conflict-review-context/historical.json";
  if (offline && existsSync(archive)) {
    const saved = JSON.parse(readFileSync(archive, "utf8"));
    assert.equal(saved.revision, revision);
    const sources: ReviewSource[] = [saved.file, ...saved.related];
    const source = sources.find(item => item.path === file);
    assert.ok(source, "缺少归档文件 " + file);
    return source.candidate;
  }
  return git("bench/tmp/review-axios.git", ["show", revision + ":" + file]);
}

function hash(root: string, text: string) {
  return git(root, ["hash-object", "-w", "--stdin"], text).trim();
}

export function stageBlob(root: string, name: string, text: string, mode = "100644") {
  git(root, ["update-index", "--add", "--cacheinfo", mode, hash(root, text), name]);
}

/** 在空的临时索引中还原三方内容，再暂存候选和关联文件。 */
export function stageSample(root: string, file: ReviewFile, related: ReviewSource[] = []) {
  assert.ok(file.base !== null);
  const stages = [file.base, file.ours, file.theirs].map((text, i) =>
    "100644 " + hash(root, text) + " " + (i + 1) + "\t" + file.path + "\n");
  git(root, ["update-index", "--index-info"], stages.join(""));
  const versions = captureConflicts(root, [file.path]);
  for (const item of [file, ...related]) stageBlob(root, item.path, item.candidate);
  return versions;
}

// 固定版本、预设变异与判定规则。历史合入结果用于衡量兼容性，不能当成业务绝对真值。
const history = [
  ["ccf6c3cb46df30e449c74868d6884cfc600327cd", "setup.py", "保留 wcwidth 依赖", '    "wcwidth",\n', ""],
  ["3b3bf9f53d6c37d1e6e8491384f7dd823927267a", "setup.py", "保留 py 的上限", "py>=1.4.33,<1.5", "py>=1.4.33"],
  ["76687030f02cf42739c123d70e59c6db501271d6", "setup.py", "保留 pluggy 最低版本", "pluggy>=0.9", "pluggy>=0.7"],
  ["40fc92398414395d33294e2051137531179d78c0", "src/_pytest/assertion/_compare_any.py", "排除类对象", "            and not isinstance(left, type)\n", ""],
  ["e9d9f71374532511f68347732a1418cc26391934", "src/_pytest/compat.py", "透传输出时仍写入本地缓冲", "        super().write(s)\n        return self._other.write(s)", "        return self._other.write(s)"],
  ["4e454724057ceda78790caaace6810194aa22dc4", "src/_pytest/debugging.py", "保留 wraps 和 partial 所需导入", "import functools\n", ""],
];

export function readMerge(repo: string, sha: string, file: string) {
  const entries = git(repo, ["merge-tree", "--write-tree", "--no-messages", sha + "^1", sha + "^2"], undefined, 1)
    .trim().split("\n").filter(line => line.endsWith("\t" + file));
  const [base, ours, theirs] = [1, 2, 3].map(stage => {
    const entry = entries.find(line => line.endsWith(" " + stage + "\t" + file));
    assert.ok(entry, sha + " 缺少冲突版本 " + stage + " " + file);
    return git(repo, ["cat-file", "blob", entry.split(" ")[1]]);
  });
  return { base, ours, theirs, reference: git(repo, ["show", sha + ":" + file]) };
}

function historical(repo: string, add: (s: Sample) => void) {
  for (const [sha, file, rule, old, replacement] of history) {
    const { base, ours, theirs, reference: merged } = readMerge(repo, sha, file);
    for (const kind of ["reference", "regression"]) {
      const candidate = kind === "reference" ? merged : edit(merged, old, replacement);
      add({ id: sha.slice(0, 9) + "/" + kind, source: "https://github.com/pytest-dev/pytest/commit/" + sha,
        expected: kind === "reference" ? "pass" : "manual", rule, file: { path: file, base, ours, theirs, candidate } });
    }
  }
}

const revision = "461391ecc5caafe3ee3fe8b40eaa9d14a5920ba4";
function excerpt(file: string, name: string) {
  const src = git(".", ["show", revision + ":" + file]);
  const start = src.indexOf("function " + name + "(");
  assert.ok(start >= 0);
  return src.slice(start, src.indexOf("\n}", start) + 2) + "\n";
}

// 正例、等价改写、丢弃一方、隐蔽回归。判定用例不放进模型输入。
function controlled(add: (s: Sample) => void) {
  function register(id: string, file: string, rule: string, merged: string,
    removeA: (s: string) => string, removeB: (s: string) => string, rewrite: string, subtle: string,
    probes: [unknown[], unknown][]) {
    const base = removeB(removeA(merged)), ours = removeB(merged), theirs = removeA(merged);
    const evaluate = (code: string) => {
      const fn = runInNewContext("(" + stripTypeScriptTypes(code) + ")", { MAX_RETRY_AFTER_MS: 120000 });
      return probes.map(([args, answer]) => Object.is(fn(...args), answer));
    };
    for (const side of [ours, theirs]) assert.ok(evaluate(side).includes(false));
    for (const [kind, candidate] of Object.entries({ merged, rewrite, oneSide: ours, subtle })) {
      const checks = evaluate(candidate);
      assert.ok(checks[0], "基础测试应通过 " + id + kind);
      assert.equal(checks.every(Boolean), kind === "merged" || kind === "rewrite", id + kind);
      add({ id: id + "/" + kind, source: id === "price" ? "pricing example" : revision + ":" + file,
        expected: checks.every(Boolean) ? "pass" : "manual", rule, file: { path: file, base, ours, theirs, candidate } });
    }
  }
  const ui = "src/server/ui/render.js", turn = excerpt(ui, "isUserTurnStart");
  register("turn", ui, "识别纯图片消息，忽略元提示", turn,
    s => edit(s, " || m.isMeta", ""), s => edit(s, 'b.type === "image" || ', ""),
    edit(turn, " || m.isMeta", " || Boolean(m.isMeta)"),
    edit(turn, "  return (m.content", '  if (m.content?.length === 1 && m.content[0].type === "image") return false;\n  return (m.content'),
    [[[ {role:"user",content:[{type:"text",text:"hi"}]} ],true], [[{role:"user",content:[{type:"image"}]}],true],
      [[{role:"user",isMeta:true,content:[{type:"text",text:"x"}]}],false], [[{role:"assistant",content:[]}],false]]);
  const config = "src/core/configStore.ts", window = excerpt(config, "inferContextWindow");
  register("window", config, "保留 Gemini 和 Claude 的上下文窗口", window,
    s => edit(s, "    [/gemini/i, 1_000_000],\n", ""), s => edit(s, "    [/claude/i, 200_000],\n", ""),
    edit(window, "/claude/i, 200_000", "/claude/i, 200000"),
    edit(window, "    [/gemini", "    [/claude/i, 128_000],\n    [/gemini"),
    [[["unknown"],128000],[["Gemini"],1000000],[["claude"],200000],[["gpt-4o"],128000]]);
  const types = "src/providers/types.ts", retry = excerpt(types, "parseRetryAfter");
  register("retry", types, "秒数与 HTTP 日期均受两分钟上限约束", retry,
    s => edit(s, "Math.min(MAX_RETRY_AFTER_MS, Math.max(0, seconds * 1000))", "Math.max(0, seconds * 1000)"),
    s => edit(s, "Math.min(MAX_RETRY_AFTER_MS, Math.max(0, when - now))", "Math.max(0, when - now)"),
    edit(retry, "Math.max(0, seconds * 1000)", "seconds * 1000"),
    edit(retry, "  const when", "  now = Date.now();\n  const when"),
    [[["2",0],2000],[["180",0],120000],[["Thu, 01 Jan 1970 00:03:00 GMT",0],120000],[["n/a",0],undefined]]);
  const price = "function price(p, vip) {\n  // Apply VIP first, then subtract 20 if the discounted amount is at least 100.\n  if (vip) p *= 0.9;\n  if (p >= 100) p -= 20;\n  return p;\n}\n";
  register("price", "price.js", "先九折后满减，折后恰好 100 也应减 20", price,
    s => edit(s, "  if (vip) p *= 0.9;\n", ""), s => edit(s, "  if (p >= 100) p -= 20;\n", ""),
    edit(price, "p *= 0.9", "p = p * 0.9"), edit(price, "  if (p >= 100)", "  if (p === 100) return p;\n  if (p >= 100)"),
    [[[50,true],45],[[100,false],80],[[200,true],160],[[110,true],99],[[50,false],50]]);
}

export function prepareSamples(repo: string) {
  return replayIndex(add => {
    controlled(add);
    historical(repo, add);
  });
}

export function replayIndex(generate: (add: (s: Sample) => void) => void, mode: "text" | "ast" = "text") {
  const root = mkdtempSync(path.join(tmpdir(), "jys-review-"));
  try {
    git(root, ["init", "-q"]);
    const samples: Sample[] = [];
    const add = (s: Sample) => {
      git(root, ["read-tree", "--empty"]);
      const versions = stageSample(root, s.file);
      try {
        const result = stagedCandidate(root, versions, mode);
        assert.deepEqual(result.files, [s.file]);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("请人工确认双方需求")) throw error;
        s.blocked = error.message;
      }
      samples.push(s);
    };
    generate(add);
    return samples;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
