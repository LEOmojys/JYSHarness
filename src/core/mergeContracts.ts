/** Compare a Git tree to both parents, using only bounded, committed JS/TS blobs. */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type ts from "typescript";
import { inspectFields } from "./mergeFields.ts";

type Files = ReadonlyMap<string, string>;
type Compiler = typeof ts;
type Change = { before?: string; after?: string };
export type ContractCheck = (left: string, right: string, tree: string) => void;
export type ContractMode = "auto" | "warn" | "strict";
const maxFiles = 80;
const maxBytes = 2 * 1024 * 1024;
const script = /\.[cm]?[jt]sx?$/i;
const maxDepth = 3;
const maxProbes = 2048;
const compilerOptions = (t: Compiler): ts.CompilerOptions => ({
  moduleResolution: t.ModuleResolutionKind.Bundler,
  noLib: true, noEmit: true, allowJs: true, checkJs: true, types: [],
});

function git(root: string, args: string[], input?: string) {
  const result = spawnSync("git", args, { cwd: root, input, windowsHide: true, timeout: 15000, maxBuffer: maxBytes + 65536 });
  if (result.status !== 0 || result.error) throw Error("Git 对象读取失败或超过容量限制");
  return result.stdout;
}

function changes(root: string, parent: string, tree: string) {
  const raw = git(root, ["diff-tree", "-r", "--no-commit-id", "--no-renames", "--no-abbrev", "--raw", "-z",
    "--no-ext-diff", "--no-textconv", "--end-of-options", parent, tree, "--"]).toString("utf8").split("\0");
  const result = new Map<string, Change>();
  for (let i = 0; i < raw.length - 1; i += 2) {
    const file = raw[i + 1];
    if (!script.test(file)) continue;
    const [mode1, mode2, old, next] = raw[i].slice(1).split(" ");
    if (!/^[a-f0-9]{40,64}$/.test(old) || !/^[a-f0-9]{40,64}$/.test(next) ||
        /[\x00-\x1f\x7f-\x9f\\\uFFFD]/.test(file)) throw Error("路径或对象标识不受支持");
    if (![mode1, mode2].every(m => /^(100644|100755|000000)$/.test(m))) throw Error("包含非普通源码文件");
    if (old !== next) result.set(file, { before: mode1 === "000000" ? undefined : old, after: mode2 === "000000" ? undefined : next });
  }
  return result;
}

function readBlobs(root: string, ids: Set<string>) {
  const data = git(root, ["cat-file", "--batch"], [...ids].join("\n") + "\n");
  const blobs = new Map<string, string>();
  let offset = 0;
  for (const id of ids) {
    const end = data.indexOf(10, offset);
    const [oid, kind, size] = data.toString("ascii", offset, end).split(" ");
    offset = end + 1;
    const length = Number(size);
    if (oid !== id || kind !== "blob" || !Number.isSafeInteger(length) || length > 256 * 1024 ||
        offset + length > maxBytes || data[offset + length] !== 10) throw Error("源码对象过大或无法读取");
    const text = new TextDecoder("utf8", { fatal: true }).decode(data.subarray(offset, offset + length));
    if (text.includes("\0")) throw Error("源码包含二进制内容");
    blobs.set(id, text);
    offset += length + 1;
  }
  return { blobs, bytes: offset };
}

function snapshots(root: string, a: Map<string, Change>, b: Map<string, Change>) {
  const files = new Set([...a.keys(), ...b.keys()]);
  if (files.size > maxFiles) throw Error("变更源码超过 " + maxFiles + " 个文件");
  const ids = new Set<string>();
  for (const { before, after } of [...a.values(), ...b.values()]) {
    if (before) ids.add(before);
    if (after) ids.add(after);
  }
  const { blobs, bytes } = readBlobs(root, ids);
  function version(diff?: Map<string, Change>) {
    const map = new Map<string, string>();
    for (const file of files) {
      const id = diff?.has(file) ? diff.get(file)!.before : (a.get(file) ?? b.get(file))!.after;
      if (id) map.set(file, blobs.get(id)!);
    }
    return map;
  }
  return { versions: [version(a), version(b), version()] as const, files, bytes };
}

// Only paths outside the union of both diffs can be shared between all three snapshots.
// Probe relative imports in batches. Never resolve against a checkout or run a project's plugins.
function expand(root: string, tree: string, input: ReturnType<typeof snapshots>, t: Compiler) {
  const { versions, files } = input;
  const known = new Map<string, { oid: string; bytes: number } | null>();
  let warning: string | undefined;
  let layer = [...files];
  for (let depth = 0; layer.length; depth++) {
    const probes = new Set<string>();
    const lookups: { candidates: string[]; version: Files }[] = [];
    for (const file of layer) {
      const sources = new Set(versions.map(v => v.get(file)));
      for (const text of sources) {
        if (!text) continue;
        const imports = t.preProcessFile(text, true, true).importedFiles;
        for (const spec of new Set(imports.map(i => i.fileName))) {
          if (!/^\.\.?\//.test(spec) || /[\x00-\x1f\\]/.test(spec)) continue;
          if (spec.length > 512) throw Error("依赖路径过长");
          if (/^\.\.(\/|$)/.test(path.posix.join(path.posix.dirname(file), spec))) continue;
          const candidates: string[] = [];
          t.resolveModuleName(spec, "/" + file, compilerOptions(t), {
            readFile: () => undefined,
            fileExists(f) {
              const name = f.slice(1);
              if (!script.test(name)) return false;
              candidates.push(name);
              if (!files.has(name) && !known.has(name)) probes.add(name);
              return versions.every(v => v.has(name));
            },
          });
          if (probes.size + known.size > maxProbes || lookups.length > maxProbes)
            throw Error("依赖路径探测超过上限");
          for (const version of versions) if (version.get(file) === text) lookups.push({ candidates, version });
        }
      }
    }
    if (probes.size) {
      const request = [...probes].map(file => tree + ":" + file + "\n").join("");
      const lines = git(root, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize) %(objectmode)"], request)
        .toString("utf8").split("\n");
      let index = 0;
      for (const file of probes) {
        const line = lines[index++];
        if (line === tree + ":" + file + " missing") { known.set(file, null); continue; }
        const [oid, type, size, mode] = line.split(" ");
        if (type === "tree") { known.set(file, null); continue; }
        if (!/^[0-9a-f]{40,64}$/.test(oid) || type !== "blob" || !/^100(644|755)$/.test(mode) || !/^\d+$/.test(size))
          throw Error("依赖不是普通源码文件");
        known.set(file, { oid, bytes: Number(size) });
      }
    }
    const next = new Set<string>();
    for (const { candidates, version } of lookups) {
      const match = candidates.find(name => version.has(name) || known.get(name));
      if (match && !files.has(match)) next.add(match);
    }
    if (!next.size) break;
    if (depth >= maxDepth) throw Error("依赖追踪超过 " + maxDepth + " 层");
    const ids = new Set<string>();
    for (const name of next) {
      const { oid, bytes } = known.get(name)!;
      if (files.size >= maxFiles || bytes > 256 * 1024 || input.bytes + bytes > maxBytes) {
        warning = "依赖路径数或源码容量超过限制";
        next.delete(name);
        known.set(name, null);
        continue;
      }
      files.add(name);
      input.bytes += bytes;
      ids.add(oid);
    }
    if (!ids.size) break;
    const { blobs } = readBlobs(root, ids);
    for (const name of next) {
      const text = blobs.get(known.get(name)!.oid)!;
      const source = t.createSourceFile(name, text, t.ScriptTarget.Latest);
      if ((source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) {
        warning = "部分依赖源码无法解析";
        continue;
      }
      for (const version of versions) version.set(name, text);
    }
    layer = [...next];
  }
  return warning;
}

// No tsconfig, plugins, package resolution on disk or execution of candidate code.
function analyze(t: Compiler, files: Files) {
  const options: ts.CompilerOptions = {
    ...compilerOptions(t), target: t.ScriptTarget.ESNext, module: t.ModuleKind.ESNext, jsx: t.JsxEmit.Preserve,
  };
  const host: ts.CompilerHost = {
    getCurrentDirectory: () => "/", getCanonicalFileName: f => f, useCaseSensitiveFileNames: () => true,
    getDefaultLibFileName: () => "", getNewLine: () => "\n", writeFile() {},
    fileExists: f => files.has(f.slice(1)), readFile: f => files.get(f.slice(1)),
    getSourceFile(f, language) {
      const text = files.get(f.slice(1));
      return text === undefined ? undefined : t.createSourceFile(f, text, language, true);
    },
  };
  const program = t.createProgram([...files.keys()].map(f => "/" + f), options, host);
  if (program.getSyntacticDiagnostics().length) throw Error("部分源码无法解析");
  const checker = program.getTypeChecker();
  const fields = inspectFields(t, checker, program.getSourceFiles());
  const diagnostics = new Map<string, { file: string; message: string }>();
  for (const file of program.getSourceFiles()) {
    if (!t.isExternalModule(file) && !file.text.includes("require(")) continue;
    for (const d of program.getSemanticDiagnostics(file)) {
      // Cross-module diagnostics only. Avoid reporting the compiler's full message (may contain literals).
      if (![2305, 2307, 2339, 2345, 2551, 2554, 2614, 2724, 2741].includes(d.code) || d.start === undefined) continue;
      const loc = file.getLineAndCharacterOfPosition(d.start);
      const token = file.text.slice(d.start, d.start + (d.length ?? 0));
      const name = /^[\w$.-]{1,80}$/.test(token) ? token : "";
      const key = JSON.stringify([file.fileName, d.start, d.code === 2551 ? 2339 : d.code]);
      diagnostics.set(key, { file: file.fileName.slice(1),
        message: file.fileName.slice(1) + ":" + (loc.line + 1) + " TS" + d.code + " " + name });
    }
  }
  return { fields, diagnostics };
}

export function compareContracts(left: Files, right: Files, merged: Files) {
  const t: Compiler = createRequire(import.meta.url)("typescript");
  const candidate = analyze(t, merged);
  const errors = new Set<string>(), warnings = new Set<string>();
  for (const [parent, other] of [[left, right], [right, left]]) {
    const prev = analyze(t, parent);
    for (const [key, { file, message }] of candidate.diagnostics) {
      // Same consumer text as its own branch, now broken by the opposite change.
      if (parent.get(file) === merged.get(file) && other.get(file) !== merged.get(file) &&
          !prev.diagnostics.has(key)) errors.add(message);
    }
    for (const [key, read] of candidate.fields.reads) {
      if (parent.get(read.file) !== merged.get(read.file) || other.get(read.file) === merged.get(read.file)) continue;
      const before = prev.fields.reads.get(key);
      if (!read.source || before?.source !== read.source) continue;
      const location = read.file + ":" + read.line + " 读取 " + read.field + "，";
      if (read.present === false && before.present) {
        (read.guarded ? warnings : errors).add(location + read.source + " 返回的对象已移除此字段");
      } else if (read.present === undefined) {
        const old = prev.fields.routes.get(read.source);
        const next = candidate.fields.routes.get(read.source);
        if (!old || !next || old.file !== next.file || !old.fields.has(read.field) || next.fields.has(read.field)) continue;
        const hint = read.source.startsWith("?") ? "同名对象可能相关，请人工确认" : "GET " + read.source;
        (read.guarded ? warnings : errors).add(location + next.file + ":" + next.line + " 已移除此字段（" + hint + "）");
      }
    }
  }
  return { errors: [...errors], warnings: [...warnings] };
}

function reason(error: unknown) {
  return error instanceof Error && /^[\u4e00-\u9fa5A-Za-z0-9 ]{1,60}$/.test(error.message)
    ? error.message : "请检查 TypeScript 是否可用及源码格式";
}

// Type checking is synchronous. A child can be stopped even during a single expensive inference.
if (import.meta.main) {
  try {
    const { tree, left, right } = JSON.parse(readFileSync(0, "utf8"));
    const input = snapshots(".", new Map(left), new Map(right));
    let warning: string | undefined;
    try { warning = expand(".", tree, input, createRequire(import.meta.url)("typescript")); }
    catch (e) { warning = reason(e); }
    const report = compareContracts(...input.versions);
    if (warning) report.warnings.push("依赖追踪不完整，" + warning);
    process.stdout.write(JSON.stringify(report));
  } catch (e) {
    process.stdout.write(JSON.stringify({ errors: [], warnings: ["未完成检查，" + reason(e)] }));
  }
}

export function contractCheck(root: string, mode: ContractMode): ContractCheck {
  return (left, right, tree) => {
    let report: ReturnType<typeof compareContracts>;
    try {
      const a = changes(root, left, tree);
      if (!a.size) return;
      const b = changes(root, right, tree);
      if (!b.size) return;
      const child = spawnSync(process.execPath, [import.meta.filename], {
        cwd: root, input: JSON.stringify({ tree, left: [...a], right: [...b] }),
        encoding: "utf8", timeout: 12_000, windowsHide: true, maxBuffer: maxBytes,
      });
      if ((child.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw Error("依赖和类型分析超过 12 秒");
      if (child.status !== 0 || !child.stdout) throw Error("接口检查进程未正常完成");
      report = JSON.parse(child.stdout);
    } catch (error) {
      report = { errors: [], warnings: ["未完成检查，" + reason(error)] };
    }
    const issues = [...report.errors, ...report.warnings];
    if (!issues.length) return;
    const text = "跨分支接口复核：" + issues.slice(0, 6).join("；") + (issues.length > 6 ? "（另有更多问题）" : "");
    if (mode === "strict" || (mode === "auto" && report.errors.length)) throw Error(text);
    console.warn(text);
  };
}
