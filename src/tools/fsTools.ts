import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { globSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { guardPath, isInside, realResolve } from "../sandbox/paths.ts";
import { num, str, bool, type Tool, type ToolContext } from "./types.ts";
import { lookupRead, storeRead } from "../util/readCache.ts";
import type { PermissionDecision } from "../permissions/engine.ts";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "build", ".harness", ".next", "target", "__pycache__"]);
const MAX_READ_LINES = 2000;
const DEFAULT_READ_CHARS = 8_000;
let tmpSeq = 0;

/**
 * 原子写：先写同目录临时文件，再 rename 覆盖。
 *
 * 直接 writeFile 在中途崩溃/断电时会把目标文件截断成半截内容；检查点只存在内存里，
 * 进程没了就跟着没了 —— 等于"改坏了还退不回去"。同目录 rename 是原子的。
 * 个别环境（杀软/句柄占用）rename 会失败，此时退回直写：可用性优先于原子性。
 */
async function writeFileAtomic(abs: string, content: string): Promise<void> {
  const tmp = path.join(path.dirname(abs), "." + path.basename(abs) + ".jys-tmp-" + process.pid + "-" + ++tmpSeq);
  await writeFile(tmp, content, "utf8");
  try {
    await rename(tmp, abs);
  } catch {
    await writeFile(abs, content, "utf8");
    await unlink(tmp).catch(() => {});
  }
}

function pathCheck(
  input: Record<string, unknown>,
  ctx: ToolContext,
  access: "read" | "write",
): PermissionDecision | null {
  const raw = str(input, "file_path") || str(input, "path");
  if (!raw) return null;
  const abs = path.isAbsolute(raw) ? raw : path.resolve(ctx.cwd, raw);
  return guardPath(abs, { access, policy: ctx.sandbox }).decision;
}

export const ReadTool: Tool = {
  name: "Read",
  description:
    "Read a text file from the filesystem. Returns line-numbered content. " +
    "Use offset/limit for large files; always read a file before editing it. " +
    "Prefer this over reading files through the shell (cat/type/Get-Content).",
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Absolute or workspace-relative path." },
      offset: { type: "number", description: "1-based first line to return." },
      limit: { type: "number", description: "Maximum lines. Without a limit, returns a page (~8k characters); continue at the reported offset." },
    },
    required: ["file_path"],
  },
  isReadOnly: true,
  isConcurrencySafe: () => true,
  toolCheck: (input, ctx) => pathCheck(input, ctx, "read"),
  async call(input, ctx) {
    const raw = str(input, "file_path");
    const abs = realResolve(path.isAbsolute(raw) ? raw : path.resolve(ctx.cwd, raw));
    const info = await stat(abs).catch(() => null);
    if (!info) return { content: "Error: file not found: " + abs, isError: true };
    if (info.isDirectory()) return { content: "Error: path is a directory: " + abs, isError: true };
    if (info.size > 5_000_000) {
      return { content: "Error: file too large (" + info.size + " bytes); use Grep to locate the region.", isError: true };
    }
    const offset = Math.max(1, num(input, "offset", 1));
    const limit = Math.max(1, num(input, "limit", MAX_READ_LINES));
    // Default paged reads and explicit line windows must not share a cache entry.
    const cacheLimit = input.limit === undefined ? 0 : limit;

    // 同一文件 + 同样的窗口 + 同样的 mtime/size 才算命中，改过就重读。
    const cached = lookupRead(abs, offset, cacheLimit, info.mtimeMs, info.size);
    if (cached) {
      return { content: cached.content, metadata: { lines: cached.total, cached: true } };
    }

    const text = (await readFile(abs, "utf8")).replace(/^\uFEFF/, "");
    const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
    const total = lines.length;
    const start = Math.min(offset, total);
    let end = Math.min(start + limit - 1, total);
    const out: string[] = [];
    let chars = 0;
    for (let i = start; i <= end; i++) {
      const line = i + "\t" + lines[i - 1];
      if (cacheLimit === 0 && out.length && chars + line.length > DEFAULT_READ_CHARS) {
        end = i - 1;
        break;
      }
      out.push(line);
      chars += line.length + 1;
    }
    const header = "<file path=\"" + abs + "\" lines=" + start + "-" + end + " of " + total + ">";
    const footer = end < total ? "</file>\n(truncated: " + (total - end) + " more lines; continue with offset=" + (end + 1) + ")" : "</file>";
    const content = header + "\n" + out.join("\n") + "\n" + footer;
    storeRead({ path: abs, offset, limit: cacheLimit, mtimeMs: info.mtimeMs, size: info.size, total, content });
    return { content, metadata: { lines: total } };
  },
};

export const WriteTool: Tool = {
  name: "Write",
  description: "Create or overwrite a file with the given content. Parent directories are created.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string" },
      content: { type: "string" },
    },
    required: ["file_path", "content"],
  },
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: () => false,
  toolCheck: (input, ctx) => pathCheck(input, ctx, "write"),
  async call(input, ctx) {
    const raw = str(input, "file_path");
    const abs = realResolve(path.isAbsolute(raw) ? raw : path.resolve(ctx.cwd, raw));
    const content = str(input, "content");
    ctx.checkpoints?.record(abs);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFileAtomic(abs, content);
    return {
      content: "Wrote " + Buffer.byteLength(content, "utf8") + " bytes to " + abs,
      metadata: { bytes: Buffer.byteLength(content, "utf8") },
    };
  },
};

export const EditTool: Tool = {
  name: "Edit",
  description:
    "Replace exact strings in a file. Use edits for several replacements in the same file, applied in order as one write. " +
    "Each old_string must be unique unless replace_all is true. Inspect the file first.",
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string" },
      old_string: { type: "string" },
      new_string: { type: "string" },
      replace_all: { type: "boolean" },
      edits: { type: "array", description: "Ordered exact replacements. Use instead of the top-level strings.", items: {
        type: "object", properties: { old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { type: "boolean" } },
        required: ["old_string", "new_string"],
      } },
    },
    required: ["file_path"],
  },
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: () => false,
  toolCheck: (input, ctx) => pathCheck(input, ctx, "write"),
  validate(input) {
    const edits = input.edits;
    if (edits !== undefined && (!Array.isArray(edits) || edits.length < 1 || edits.length > 12 ||
        "old_string" in input || "new_string" in input || "replace_all" in input)) {
      return "Provide 1–12 edits or one top-level replacement, without mixing the two forms";
    }
    for (const edit of editOperations(input)) {
      if (!edit || typeof edit !== "object" || Array.isArray(edit) || typeof edit.old_string !== "string" ||
          !edit.old_string || typeof edit.new_string !== "string" ||
          (edit.replace_all !== undefined && typeof edit.replace_all !== "boolean")) {
        return "Each edit needs a nonempty old_string, a new_string, and optional boolean replace_all";
      }
      if (edit.old_string === edit.new_string) return "old_string and new_string are identical";
    }
    return null;
  },
  async call(input, ctx) {
    const raw = str(input, "file_path");
    const abs = realResolve(path.isAbsolute(raw) ? raw : path.resolve(ctx.cwd, raw));
    const info = await stat(abs).catch(() => null);
    if (!info) return { content: "Error: file not found: " + abs, isError: true };
    // 和 Read 一样设上限：没有 stat/上限时，Edit 一个 2GB 日志会先把进程读爆
    //（checkpoints.record 与 commitCall 还会各整读一遍）。
    if (info.size > 5_000_000) {
      return { content: "Error: file too large (" + info.size + " bytes); edit only works on files under 5MB.", isError: true };
    }
    const rawText = await readFile(abs, "utf8").catch(() => null);
    if (rawText === null) return { content: "Error: file not found: " + abs, isError: true };
    // BOM 必须单独处理：Read 展示时剥掉了它，模型照着输出去构造 old_string，
    // 而这里的原文带 BOM —— 不剥的话"改首行"永远 old_string not found。
    const hadBom = rawText.charCodeAt(0) === 0xfeff;
    const original = hadBom ? rawText.slice(1) : rawText;
    // Read 会按行展示且模型通常输出 LF。Windows checkout 的 CRLF 文件应做等价匹配，
    // 但写回仍沿用文件原有 EOL，避免模型为了修代码而先用 shell 改整份换行。
    const hasCrLf = original.includes("\r\n");
    const mixedEol = hasCrLf && /(^|[^\r])\n/.test(original);
    const eol = hasCrLf ? "\r\n" : "\n";
    const operations = editOperations(input);
    let updated = original;
    let total = 0;
    const snippets: string[] = [];
    for (const [index, edit] of operations.entries()) {
      const oldStr = str(edit, "old_string");
      const newStr = str(edit, "new_string");
      const matchOld = mixedEol ? oldStr : oldStr.replace(/\r?\n/g, eol);
      const replacement = mixedEol ? newStr : newStr.replace(/\r?\n/g, eol);
      const label = operations.length > 1 ? "Edit " + (index + 1) + ": " : "";
      if (!matchOld || matchOld === replacement) {
        return { content: "Error: " + label + "old_string must be nonempty and differ from new_string after newline matching.", isError: true };
      }
      const firstIdx = updated.indexOf(matchOld);
      if (firstIdx === -1) {
        return {
          content: "Error: " + label + "old_string not found in " + abs + ". " + nearestHint(updated, oldStr) +
            " Match exactly (including indentation); use Read with offset/limit on that region.",
          isError: true,
        };
      }
      let count = 1;
      for (let i = updated.indexOf(matchOld, firstIdx + matchOld.length); i !== -1; i = updated.indexOf(matchOld, i + matchOld.length)) count++;
      if (count > 1 && !bool(edit, "replace_all", false)) {
        return { content: "Error: " + label + "old_string appears " + count + " times. Add more context, or set replace_all=true.", isError: true };
      }
      const lineNo = updated.slice(0, firstIdx).split("\n").length;
      updated = updated.split(matchOld).join(replacement);
      total += count;
      const start = Math.max(0, lineNo - 3);
      const nearby = updated.split("\n").slice(start, lineNo + 3);
      snippets.push(label + "around line " + lineNo + ":\n" +
        nearby.map((line, i) => String(start + i + 1).padStart(5) + "\t" + line).join("\n"));
    }
    ctx.checkpoints?.record(abs);
    await writeFileAtomic(abs, hadBom ? "\uFEFF" + updated : updated);
    return {
      content: "Updated " + abs + " (" + total + " replacement" + (total > 1 ? "s" : "") + ") " + snippets.join("\n\n"),
      metadata: { replacements: total },
    };
  },
};

function editOperations(input: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(input.edits) ? input.edits : [input];
}

/** old_string 没命中时，指出原文件里最接近的那一行，省掉一次“整文件重读”。 */
function nearestHint(original: string, oldStr: string): string {
  const needle = oldStr.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length >= 4);
  if (!needle) return "";
  const lines = original.split(/\r?\n/);
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < lines.length; i++) {
    const candidate = lines[i]!.trim();
    if (!candidate) continue;
    let score = 0;
    const short = needle.slice(0, 40);
    for (let k = 0; k < short.length && k < candidate.length; k++) {
      if (short[k] === candidate[k]) score++;
      else break;
    }
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  if (best < 0 || bestScore < 4) return "";
  return "Closest line " + (best + 1) + ": " + JSON.stringify(lines[best]!.slice(0, 160)) + ".";
}

function walk(root: string, dir: string, out: string[], limit: number): void {
  if (out.length >= limit) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (out.length >= limit) return;
    if (e.name.startsWith(".") && e.name !== ".gitignore") {
      if (IGNORED_DIRS.has(e.name)) continue;
    }
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (IGNORED_DIRS.has(e.name)) continue;
      walk(root, abs, out, limit);
    } else if (e.isFile()) {
      out.push(abs);
    }
  }
}

export const GlobTool: Tool = {
  name: "Glob",
  description: 'Find files by glob pattern (e.g. "src/**/*.ts"). Returns paths sorted by path. Prefer this over shell ls/dir/Get-ChildItem for discovery.',
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: "string", description: "Directory to search (default: workspace root)." },
    },
    required: ["pattern"],
  },
  isReadOnly: true,
  isConcurrencySafe: () => true,
  // 读工具也要过路径守卫：没有 toolCheck 时 `Glob({path:"C:\\Windows"})` 能直接列举
  // 工作区外的目录 —— Read 会被 ask，Glob/Grep 却静默放行，等于沙箱有一条侧门。
  toolCheck: (input, ctx) => pathCheck(input, ctx, "read"),
  async call(input, ctx) {
    const pattern = str(input, "pattern");
    // 相对路径必须相对会话 cwd，而不是服务进程的 cwd（否则会扫错目录）。
    const rawBase = str(input, "path");
    const base = realResolve(rawBase ? (path.isAbsolute(rawBase) ? rawBase : path.resolve(ctx.cwd, rawBase)) : ctx.cwd);
    let matches: string[] = [];
    try {
      const found = globSync(pattern, { cwd: base }) as string[];
      matches = found.map((p) => path.resolve(base, p));
    } catch {
      matches = [];
    }
    if (!matches.length) {
      const all: string[] = [];
      walk(ctx.workspaceRoot, ctx.workspaceRoot, all, 5000);
      const re = new RegExp("^" + pattern.split("**").map((s) => s.replace(/[.+^$\(\)|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, ".")).join(".*") + "$");
      matches = all.filter((f) => re.test(path.relative(ctx.workspaceRoot, f).split(path.sep).join("/")));
      // 兜底正则也没命中就返回空：把"全部文件"当成匹配结果，会让模型以为模式命中了，
      // 接着基于一堆无关路径做决定（而且白烧几千 token）。
      if (!matches.length) {
        return { content: "No files matched pattern: " + pattern + " (searched " + all.length + " files)", metadata: { count: 0 } };
      }
    }
    matches = [...new Set(matches)].sort();
    const shown = matches.slice(0, 200);
    const body = shown.map((m) => (isInside(ctx.workspaceRoot, m) ? path.relative(ctx.workspaceRoot, m).split(path.sep).join("/") : m)).join("\n");
    const extra = matches.length > shown.length ? "\n…(" + (matches.length - shown.length) + " more)" : "";
    return { content: matches.length ? body + extra : "No files matched pattern: " + pattern, metadata: { count: matches.length } };
  },
};

export const GrepTool: Tool = {
  name: "Grep",
  description:
    "Search file contents with a regular expression. Returns matching lines with file:line. " +
    "Set max_results to 8 or fewer to include surrounding lines and inspect a target for editing in one call.",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: "string" },
      include: { type: "string", description: "Glob filter such as *.ts" },
      max_results: { type: "number" },
      context: { type: "number", description: "Surrounding lines per match (0–40). Defaults to 8 for max_results ≤ 8 and 0 otherwise." },
      ignore_case: { type: "boolean", description: "Case-insensitive match (default false)." },
    },
    required: ["pattern"],
  },
  isReadOnly: true,
  isConcurrencySafe: () => true,
  toolCheck: (input, ctx) => pathCheck(input, ctx, "read"),
  async call(input, ctx) {
    const source = str(input, "pattern");
    let re: RegExp;
    try {
      re = new RegExp(source, bool(input, "ignore_case", false) ? "i" : "");
    } catch (e) {
      return { content: "Error: invalid regular expression: " + source, isError: true };
    }
    const rawBase = str(input, "path");
    const base = realResolve(rawBase ? (path.isAbsolute(rawBase) ? rawBase : path.resolve(ctx.cwd, rawBase)) : ctx.workspaceRoot);
    const include = str(input, "include");
    const maxResults = num(input, "max_results", 100);
    const defaultContext = maxResults > 0 && maxResults <= 8 ? 8 : 0;
    const context = Math.min(40, Math.max(0, Math.floor(num(input, "context", defaultContext))));
    const files: string[] = [];
    // grep 的 path 允许是文件（模型经常这么用），此时不要递归整个目录。
    let isFileTarget = false;
    try {
      isFileTarget = statSync(base).isFile();
    } catch {
      return { content: "Error: path not found: " + base, isError: true };
    }
    if (isFileTarget) files.push(base);
    else walk(base, base, files, 20000);
    // include 的正则只取决于参数，不该对每个文件重新编译一遍（原来在循环里 new RegExp，
    // 两万个文件 = 两万次编译）。
    const includeRe = include
      ? new RegExp("^" + include.replace(/[.+^$\(\)|\\]/g, "\\$&").replace(/\*/g, ".*") + "$")
      : null;
    const hits: string[] = [];
    const excerpts: string[] = [];
    const observations: { path: string; mtimeMs: number; size: number }[] = [];
    let usedChars = 0;
    let omitted = false;
    for (const file of files) {
      if (hits.length >= maxResults) break;
      if (includeRe && !includeRe.test(path.basename(file))) continue;
      let text: string;
      let st;
      try {
        st = await stat(file);
        if (st.size > 2_000_000) continue;
        text = await readFile(file, "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      const matches: number[] = [];
      const rel = isInside(ctx.workspaceRoot, file) ? path.relative(ctx.workspaceRoot, file).split(path.sep).join("/") : file;
      for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
        if (re.test(lines[i])) {
          matches.push(i);
          hits.push(rel + ":" + (i + 1) + ": " + lines[i].slice(0, 240));
        }
      }
      if (!context || !matches.length) continue;
      let lastLine = -1;
      const shown: string[] = [];
      for (const match of matches) {
        const start = Math.max(0, match - context, lastLine + 1);
        const end = Math.min(lines.length - 1, match + context);
        if (end < start) continue;
        if (start > lastLine + 1 && shown.length) shown.push("...");
        for (let i = start; i <= end; i++) {
          const body = lines[i]!.replace(/\r$/, "");
          shown.push((i + 1) + "\t" + (body.length > 400 ? body.slice(0, 400) + " [line shortened]" : body));
        }
        lastLine = end;
      }
      const excerpt = rel + ":\n" + shown.join("\n");
      if (usedChars + excerpt.length > 14_000) {
        omitted = true;
        continue;
      }
      usedChars += excerpt.length + 2;
      excerpts.push(excerpt);
      // Register the pre-read stamp only for files whose excerpt is included.
      observations.push({ path: path.resolve(file), mtimeMs: st.mtimeMs, size: st.size });
    }
    const content = hits.length ? hits.join("\n") : "No matches for /" + source + "/ under " + base;
    return {
      content: context && hits.length
        ? [...excerpts, ...(omitted ? ["[Some match context omitted. Narrow path or max_results, or use Read.]"] : [])].join("\n\n")
        : content,
      metadata: { count: hits.length, observations },
    };
  },
};

export const fsTools: Tool[] = [ReadTool, WriteTool, EditTool, GlobTool, GrepTool];
