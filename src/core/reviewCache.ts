/** 仅保存可重新核验的用例草案或模型原文，绝不保存放行决定。 */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type ts from "typescript";

export type CacheMode = "checks" | "exact";
const MAX_AGE = 24 * 3600_000;
const MAX_SIZE = 128 * 1024;
const FORMAT = "review-1";

export function digest(input: unknown) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

// 保留节点边界、运算符、原始字面量及执行顺序。不能用合并审查中宽松的局部证据代替完整语法树。
export function sourceKey(file: string, source: string | null): string {
  if (!source || !/\.c?js$/i.test(file)) return digest(["text", source]);
  return scriptKey(file, source);
}

/** Full JS/TS syntax comparison for input reviews. Keep the narrower cache eligibility above. */
export function scriptKey(file: string, source: string): string {
  const raw = () => digest(["text", source]);
  if (source.startsWith("#!")) return raw();
  try {
    const t: typeof ts = createRequire(import.meta.url)("typescript");
    const src = t.createSourceFile(file, source, t.ScriptTarget.Latest, true);
    if ((src as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) return raw();
    const tokens: (number | string)[] = [];
    let end = 0;
    function visit(n: ts.Node) {
      const children = n.getChildren(src);
      if (t.isJSDoc(n)) return;
      // 仅跳过已归属于完整语句的可选结束符。空语句、for 分隔符和换行导致的树形变化仍保留。
      const optionalEnd = n.kind === t.SyntaxKind.SemicolonToken &&
        (t.isExpressionStatement(n.parent) || t.isVariableStatement(n.parent) || t.isReturnStatement(n.parent) ||
         t.isThrowStatement(n.parent) || t.isBreakStatement(n.parent) || t.isContinueStatement(n.parent));
      if (!optionalEnd) tokens.push(n.kind);
      if (children.length) {
        for (const child of children) visit(child);
      } else if (t.isToken(n)) {
        const start = n.getStart(src);
        const trivia = source!.slice(end, start);
        // 保留编译、覆盖率、代码生成和 lint 指令。未知的特殊注释也退回原文。
        if (/[@#!]|\/\/\/|eslint|prettier|istanbul|c8\b|vite|webpack|sourceURL|__PURE__|tslint|region|flow\b|biome|ignore|pragma/i.test(trivia)) {
          throw new Error("sensitive trivia");
        }
        if (!optionalEnd) tokens.push(source!.slice(start, n.end));
        end = n.end;
      }
      if (!optionalEnd) tokens.push(-1);
    }
    visit(src);
    if (end !== source.length) return raw();
    return digest(["js", t.version, tokens]);
  } catch {
    return raw();
  }
}

export function reviewCache(root: string, mode: CacheMode, scope: unknown) {
  const dir = path.join(root, ".git", "jys-review-cache");
  const salt = digest([FORMAT, process.versions.node, scope]);
  function available(create: boolean) {
    if (!lstatSync(path.dirname(dir)).isDirectory()) return false;
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    return lstatSync(dir).isDirectory();
  }
  function read(key: string): string | undefined {
    try {
      if (!available(false)) return;
      const file = path.join(dir, key + ".json");
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_SIZE) return;
      const row = JSON.parse(readFileSync(file, "utf8"));
      const age = Date.now() - row.created;
      if (row.key === key && Number.isSafeInteger(row.created) && typeof row.value === "string" && age >= 0 && age < MAX_AGE &&
          row.checksum === digest([key, row.created, row.value])) return row.value;
    } catch { /* 损坏或缺失时走正常流程 */ }
  }
  function write(key: string, value: string) {
    const tmp = path.join(dir, randomUUID() + ".tmp");
    let owned = false;
    try {
      const created = Date.now();
      const data = JSON.stringify({ key, created, value, checksum: digest([key, created, value]) });
      if (Buffer.byteLength(data) > MAX_SIZE || !available(true)) return;
      writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
      owned = true;
      renameSync(tmp, path.join(dir, key + ".json"));
      owned = false;
      const rows = readdirSync(dir).filter(f => /^[a-f0-9]{64}\.json$/.test(f))
        .map(f => ({ f, time: lstatSync(path.join(dir, f)).mtimeMs })).sort((a,b) => b.time - a.time);
      rows.forEach(({ f, time }, i) => {
        if (i >= 128 || created - time >= MAX_AGE) unlinkSync(path.join(dir, f));
      });
    } catch { /* 缓存写入失败不能影响验收 */ }
    finally { if (owned) try { unlinkSync(tmp); } catch { /* 尽力回收 */ } }
  }
  return {
    entry(kind: "draft" | "review", input: unknown) {
      if (kind === "review" && mode !== "exact") return;
      const key = digest([salt, kind, input]);
      return { read: () => read(key), write: (value: string) => write(key, value) };
    },
  };
}

export type ReviewCache = ReturnType<typeof reviewCache>;
