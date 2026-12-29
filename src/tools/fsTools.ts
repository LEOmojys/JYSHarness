import { MAX_PAGE, readPage, searchText } from "./textWindow.ts";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { readdirSync, renameSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { guardPath, isInside, realResolve } from "../sandbox/paths.ts";
import { num, str, bool, type Tool, type ToolContext } from "./types.ts";
import { fileVersion, lookupRead, storeRead } from "../util/readCache.ts";
import { protectedRead } from "../sandbox/readPolicy.ts";
import { MAX_IMAGE_BYTES, toolImage } from "./image.ts";
import { restrictedSearchPath } from "../permissions/rules.ts";
import { REDACTED, redactSecrets } from "../util/redact.ts";
import type { PermissionDecision } from "../permissions/engine.ts";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "build", ".harness", ".next", "target", "__pycache__"]);
let tmpSeq = 0;

/**
 * 原子写：先写同目录临时文件，再 rename 覆盖。
 *
 * 直接 writeFile 在中途崩溃/断电时会把目标文件截断成半截内容；检查点只存在内存里，
 * 进程没了就跟着没了 —— 等于"改坏了还退不回去"。同目录 rename 是原子的。
 * 临时文件异步写入，最终版本核对和替换之间不让出事件循环。替换失败时保留原文件。
 */
async function writeFileAtomic(abs: string, content: string, before: Stats | null, ctx: ToolContext) {
  if (ctx.withinScope?.(abs) === false) throw new Error("Outside delegated scope.");
  const prior = before ? fileVersion(before) : null;
  const rejected = ctx.sharedEdits?.check(abs, prior, content);
  if (rejected) {
    ctx.onWriteConflict?.(abs, "sibling");
    return { content: rejected, isError: true, metadata: { observationBlocked: true, outcomeUnknown: false } };
  }
  const tmp = path.join(path.dirname(abs), "." + path.basename(abs) + ".jys-tmp-" + process.pid + "-" + ++tmpSeq);
  const handle = await open(tmp, "wx", before ? before.mode & 0o777 : undefined);
  let committed = false;
  try {
    try {
      await handle.writeFile(content, { encoding: "utf8", signal: ctx.signal });
      if (before && process.platform !== "win32") await handle.chmod(before.mode & 0o777);
    } finally {
      await handle.close();
    }
    ctx.signal?.throwIfAborted();
    if (ctx.checkApproval?.() === false || ctx.withinScope?.(abs) === false) throw new Error("Permission or target changed before file commit.");
    const current = statSync(abs, {throwIfNoEntry:false});
    if ((current ? fileVersion(current) : null) !== prior) {
      ctx.onWriteConflict?.(abs, "version");
      return { content: "File changed during edit. Read it again before retrying.", isError: true,
        metadata: { observationBlocked: true, outcomeUnknown: false } };
    }
    const original = ctx.checkpoints?.record(abs, content);
    renameSync(tmp, abs);
    committed = true;
    const version = fileVersion(statSync(abs));
    ctx.onFileCommit?.(abs, version);
    ctx.sharedEdits?.commit(abs, prior, version, original, content);
    ctx.onCommittedText?.(abs, version, content);
    return [{path:abs,version}];
  } finally {
    if (!committed) await unlink(tmp).catch(() => {});
  }
}

function pathCheck(
  input: Record<string, unknown>,
  ctx: ToolContext,
  access: "read" | "write",
): PermissionDecision | null {
  const raw = str(input, "file_path", str(input, "path"));
  if (!raw.trim()) return { behavior: "deny", reason: "tool_check_deny", message: "A nonempty path is required." };
  const abs = path.isAbsolute(raw) ? raw : path.resolve(ctx.cwd, raw);
  if (ctx.withinScope?.(abs) === false) return {
    behavior: "deny", reason: "tool_check_deny", message: "Outside delegated scope or linked path. Use an explicitly allowed path.",
  };
  const dependencyError = access === "write" && ctx.dependencyWriteError?.(path.resolve(abs));
  if (dependencyError) return { behavior: "deny", reason: "tool_check_deny", message: dependencyError };
  return guardPath(abs, { access, policy: ctx.sandbox }).decision;
}

function fileTarget(input: Record<string, unknown>, ctx: ToolContext) {
  const requested = path.resolve(ctx.cwd, str(input, "file_path"));
  const abs = realResolve(requested);
  if (ctx.withinScope && (!ctx.withinScope(requested) || !ctx.withinScope(abs))) throw new Error("Outside delegated scope.");
  return abs;
}

export const ReadTool: Tool = {
  name: "Read",
  description:
    "Read a text file from the filesystem. Returns line-numbered content. " +
    "Use offset/limit for large files. Continue long lines with the returned offset and column. Read before editing. " +
    "Prefer this over reading files through the shell (cat/type/Get-Content).",
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Absolute or workspace-relative path." },
      as_image: { type: "boolean", description: "Request one-time approval to view a local PNG/JPEG/WebP up to 3 MiB, e.g. an MCP render saved to disk." },
      offset: { type: "integer", minimum: 1, description: "1-based first line to return." },
      column: { type: "integer", minimum: 1, description: "1-based UTF-16 column after masking. Use with limit=1 for a 2k-character excerpt, or omit limit for larger pages." },
      limit: { type: "number", description: "Maximum lines. Without a limit, returns a page (~8k characters); continue at the reported offset." },
    },
    required: ["file_path"],
  },
  isReadOnly: true,
  isConcurrencySafe: () => true,
  toolCheck(input, ctx) {
    const decision = pathCheck(input, ctx, "read");
    if (decision?.behavior === "deny" || input.as_image !== true) return decision;
    return { behavior: "ask", reason: "tool_check_ask", canRemember: false,
      message: (decision?.message ?? "") + "图片原始内容无法文本脱敏，将写入会话并发送给模型。仅本次允许读取这张图？" };
  },
  async call(input, ctx) {
    const abs = fileTarget(input, ctx);
    const info = await stat(abs).catch(() => null);
    if (!info) return { content: "Error: file not found: " + abs, isError: true };
    if (info.isDirectory()) return { content: "Error: path is a directory: " + abs, isError: true };
    if (!info.isFile()) return { content: "Error: expected a regular file", isError: true };
    if (input.as_image === true) {
      if (info.size > MAX_IMAGE_BYTES) return { content: "Image exceeds 3 MiB. Render a smaller preview.", isError: true };
      const file = await open(abs, "r");
      try {
        const bytes = Buffer.alloc(info.size);
        const { bytesRead } = await file.read(bytes, 0, info.size, 0);
        ctx.signal.throwIfAborted();
        if (bytesRead !== info.size || fileVersion(info) !== fileVersion(await file.stat()) ||
            ctx.checkApproval?.() === false || fileTarget(input, ctx) !== abs) {
          return { content: "Image or permission changed during read.", isError: true };
        }
        const image = toolImage(bytes);
        return image ? { content: "Local image attached (" + image.mediaType + ")", images: [image] }
          : { content: "Expected a PNG, JPEG or WebP image.", isError: true };
      } finally { await file.close(); }
    }
    const offset = Math.max(1, Math.floor(num(input,"offset",1)));
    const limit = input.limit === undefined ? 0 : Math.max(1,Math.floor(num(input,"limit",2000)));
    const column = Math.max(1,Math.floor(num(input,"column",1)));
    ctx.signal?.throwIfAborted();
    const targeted = column > 1 && limit === 1;
    const maxPage = Math.min(targeted ? 2048 : MAX_PAGE, Math.max(2, (ctx.resultBudget ?? 50_000) - abs.length - 256));
    const version = fileVersion(info);
    const observations = [{path:abs,version}];
    const cached = lookupRead(abs,offset,limit,info.mtimeMs,info.size,column,maxPage,version);
    if (cached) return { content:cached.content, metadata:{ observations, lines:cached.total, cached:true, next:cached.next } };
    try {
      const page = await readPage(abs,info.size,offset,limit,column,ctx.signal,maxPage);
      if (fileVersion(await stat(abs)) !== version) return {content:"File changed while reading. Read it again.",isError:true};
      storeRead({path:abs,offset,limit,column,maxPage,version,mtimeMs:info.mtimeMs,size:info.size,...page});
      return { content:page.content, metadata:{ observations, lines:page.total, next:page.next } };
    } catch (e) {
      if (ctx.signal?.aborted) throw e;
      return { content:"Error reading file: " + String(e), isError:true };
    }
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
    const abs = fileTarget(input, ctx);
    const content = str(input, "content");
    const info = await stat(abs).catch(err => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (info && !info.isFile()) return {content:"Error: expected a regular file",isError:true};
    const blocked = ctx.checkFileVersion?.(abs, info ? fileVersion(info) : null);
    if (blocked) return {content:blocked,isError:true,metadata:{observationBlocked:true}};
    if (info && info.size > 5_000_000) {
      return { content: "Blocked: cannot overwrite a file larger than 5MB from a partial read. Write to a new file.", isError: true };
    }
    if (content.includes(REDACTED)) {
      const existing = info?.isFile() ? await readFile(abs, "utf8") : "";
      if (redactSecrets(existing) !== existing) {
        return { content: "Blocked: masked values cannot replace credentials. Use Edit on non-sensitive lines.", isError: true };
      }
    }
    if (ctx.withinScope?.(abs) === false || ctx.checkApproval?.() === false) {
      return { content: "Permission or scope changed before write.", isError: true, metadata: { permissionChanged: true } };
    }
    const rejected = ctx.repairError?.(abs, content);
    if (rejected) return { content: rejected, isError: true, metadata: { outcomeUnknown: false } };
    await mkdir(path.dirname(abs), { recursive: true });
    const observations = await writeFileAtomic(abs, content, info, ctx);
    if (!Array.isArray(observations)) return observations;
    return {
      content: "Wrote " + Buffer.byteLength(content, "utf8") + " bytes to " + abs,
      metadata: { observations, bytes: Buffer.byteLength(content, "utf8") },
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
    const abs = fileTarget(input, ctx);
    const info = await stat(abs).catch(() => null);
    if (!info) {
      const blocked = ctx.checkFileVersion?.(abs, null);
      if (blocked) return { content: blocked, isError: true, metadata: { observationBlocked: true } };
      return { content: "Error: file not found: " + abs, isError: true };
    }
    if (!info.isFile()) return {content:"Error: expected a regular file",isError:true};
    const blocked = ctx.checkFileVersion?.(abs, fileVersion(info));
    if (blocked) return {content:blocked,isError:true,metadata:{observationBlocked:true}};
    // 和 Write 一样设上限：没有 stat/上限时，Edit 一个 2GB 日志会先把进程读爆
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
    if (operations.some(edit => str(edit, "new_string").includes(REDACTED)) && redactSecrets(original) !== original) {
      return { content: "Blocked: masked values cannot replace credentials. Edit non-sensitive lines only.", isError: true };
    }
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
          content: "Error: " + label + "old_string not found in " + abs + ". " + nearestHint(redactSecrets(updated), oldStr) +
            " Match exactly (including indentation); use Read with offset/limit on that region.",
          isError: true,
        };
      }
      let count = 1;
      for (let i = updated.indexOf(matchOld, firstIdx + matchOld.length); i !== -1; i = updated.indexOf(matchOld, i + matchOld.length)) count++;
      if (count > 1 && !bool(edit, "replace_all", false)) {
        return { content: "Error: " + label + "old_string appears " + count + " times. Add more context, or set replace_all=true.", isError: true };
      }
      // Check before split/join: a short search term can amplify a small edit into gigabytes.
      if (count > 1 && replacement.length > matchOld.length &&
          updated.length + count * (replacement.length - matchOld.length) > 5_000_000) {
        return {content:"Error: replace_all would exceed the editing limit. Narrow the match.",isError:true};
      }
      const lineNo = updated.slice(0, firstIdx).split("\n").length;
      updated = updated.split(matchOld).join(replacement);
      total += count;
      const start = Math.max(0, lineNo - 3);
      const nearby = redactSecrets(updated).split("\n").slice(start, lineNo + 3);
      snippets.push(label + "around line " + lineNo + ":\n" +
        nearby.map((line, i) => String(start + i + 1).padStart(5) + "\t" + line).join("\n"));
    }
    const content = hadBom ? "\uFEFF" + updated : updated;
    const rejected = ctx.repairError?.(abs, content);
    if (rejected) return { content: rejected, isError: true, metadata: { outcomeUnknown: false } };
    const observations = await writeFileAtomic(abs, content, info, ctx);
    if (!Array.isArray(observations)) return observations;
    return {
      content: "Updated " + abs + " (" + total + " replacement" + (total > 1 ? "s" : "") + ") " + snippets.join("\n\n"),
      metadata: { observations, replacements: total },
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

// Only descend through actual directories. A glob pattern is a filter, never
// a second filesystem root. An explicit file can still get its own approval.
function walk(dir: string, out: string[], limit: number, ctx: ToolContext, tool: "Glob" | "Grep"): void {
  if (out.length >= limit) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (out.length >= limit) return;
    if (e.isSymbolicLink() || IGNORED_DIRS.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    if (ctx.withinScope?.(abs) === false) continue;
    if (protectedRead(abs, abs) || restrictedSearchPath(ctx.readRules, tool, ctx.workspaceRoot, abs)) continue;
    if (e.isDirectory()) {
      walk(abs, out, limit, ctx, tool);
    } else if (e.isFile()) {
      out.push(abs);
    }
  }
}

export const GlobTool: Tool = {
  name: "Glob",
  description: 'Find files by relative glob (e.g. "src/**/*.ts"). Directory searches skip restricted files and links.',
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
  toolCheck: (input, ctx) => pathCheck({ path: str(input, "path") || ctx.cwd }, ctx, "read"),
  async call(input, ctx) {
    const pattern = str(input, "pattern");
    // 相对路径必须相对会话 cwd，而不是服务进程的 cwd（否则会扫错目录）。
    const rawBase = str(input, "path");
    const base = realResolve(rawBase ? (path.isAbsolute(rawBase) ? rawBase : path.resolve(ctx.cwd, rawBase)) : ctx.cwd);
    if (ctx.withinScope?.(base) === false) return { content: "Outside delegated scope.", isError: true };
    const all: string[] = [];
    walk(base, all, 20000, ctx, "Glob");
    let matches: string[];
    try {
      const relativePattern = pattern.replace(/^\.[\\/]/, "");
      matches = all.filter(file => path.matchesGlob(path.relative(base, file), relativePattern)).sort();
    } catch {
      return { content: "Invalid glob pattern.", isError: true };
    }
    const shown = matches.slice(0, 200);
    const body = shown.map((m) => (isInside(ctx.workspaceRoot, m) ? path.relative(ctx.workspaceRoot, m).split(path.sep).join("/") : m)).join("\n");
    const extra = matches.length > shown.length ? "\n…(" + (matches.length - shown.length) + " more)" : "";
    return { content: matches.length ? body + extra : "No files matched pattern: " + pattern, metadata: { count: matches.length } };
  },
};

export const GrepTool: Tool = {
  name: "Grep",
  description:
    "Search masked file contents with a regular expression. Directory searches skip restricted files and links. " +
    "For long lines, pass the line number as offset and the suggested column to Read. " +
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
  toolCheck: (input, ctx) => pathCheck({ path: str(input, "path") || ctx.workspaceRoot }, ctx, "read"),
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
    if (ctx.withinScope?.(base) === false) return { content: "Outside delegated scope.", isError: true };
    const include = str(input, "include");
    const maxResults = Math.min(1000, Math.max(1,Math.floor(num(input, "max_results", 100))));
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
    else walk(base, files, 20000, ctx, "Grep");
    // include 的正则只取决于参数，不该对每个文件重新编译一遍（原来在循环里 new RegExp，
    // 两万个文件 = 两万次编译）。
    const includeRe = include
      ? new RegExp("^" + include.replace(/[.+^$\(\)|\\]/g, "\\$&").replace(/\*/g, ".*") + "$")
      : null;
    const hits: string[] = [];
    const excerpts: string[] = [];
    const observations: { path: string; version: string }[] = [];
    // A matching line is a possible input, not sufficient evidence to edit.
    const searchInputs: typeof observations = [];
    const hitLimit = Math.min(35_000, (ctx.resultBudget ?? 50_000) - 512);
    let usedChars = 0;
    let omitted = false, skipped = 0, hitChars = 0;
    for (const file of files) {
      ctx.signal?.throwIfAborted();
      if (hits.length >= maxResults || hitChars >= hitLimit) break;
      if (includeRe && !includeRe.test(path.basename(file))) continue;
      if (ctx.withinScope?.(file) === false) continue;
      try {
        const st = await stat(file);
        if (!st.isFile()) continue;
        const result = await searchText(file,st.size,re,maxResults-hits.length,context,ctx.signal);
        if (!result.hits.length) continue;
        const rel = isInside(ctx.workspaceRoot,file) ? path.relative(ctx.workspaceRoot,file).split(path.sep).join("/") : file;
        for (const hit of result.hits) {
          const row = rel + ":" + hit;
          hits.push(row);
          hitChars += row.length+1;
          if (hitChars >= hitLimit) break;
        }
        if (!context) {
          if (ctx.depth > 0 && searchInputs.length < 8) searchInputs.push({ path: path.resolve(file), version: fileVersion(st) });
          continue;
        }
        const excerpt = rel + ":\n" + result.shown.join("\n");
        if (usedChars + excerpt.length > 14_000) {
          omitted = true;
          continue;
        }
        usedChars += excerpt.length+2;
        excerpts.push(excerpt);
        if (result.incomplete) omitted = true;
        else observations.push({path:path.resolve(file),version:fileVersion(st)});
      } catch(e) {
        if (ctx.signal?.aborted) throw e;
        if (isFileTarget) return {content:"Error searching file: "+String(e),isError:true};
        skipped++;
      }
    }
    const output = hits.length ? (excerpts.length ? excerpts.join("\n\n") : hits.join("\n")) :
      "No matches for /" + source + "/ under " + base;
    return {
      content: output + (omitted || hitChars>=hitLimit ? "\n[Some results omitted. Narrow path or use Read.]" : "") +
        (skipped ? "\n[Skipped "+skipped+" unreadable, binary or oversized-line files.]" : ""),
      metadata: { count:hits.length, observations, skipped, ...(searchInputs.length ? { searchInputs } : {}) },
    };
  },
};

export const fsTools: Tool[] = [ReadTool, WriteTool, EditTool, GlobTool, GrepTool];
