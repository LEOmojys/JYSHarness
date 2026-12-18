/**
 * npm-scripts — 项目级只读命令插件。
 *
 * 命令：/scripts [关键词]
 * 每次调用都重新读取 ctx.workspaceRoot 下的 package.json，只展示 npm scripts，
 * 不执行脚本、不修改 package.json、不联网，也没有任何外部依赖。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCode(err: unknown): string {
  return isRecord(err) && typeof err.code === "string" ? err.code : "";
}

/** 脚本值按 JSON 原样展示；非字符串值也给出可读结果，而不是抛错。 */
function formatScriptValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/** 只按名称过滤，不区分大小写；多个词用空格分隔时要求全部命中（AND）。 */
function matchesFilter(name: string, words: string[]): boolean {
  const lower = name.toLowerCase();
  return words.every((word) => lower.includes(word));
}

export function splitFilterWords(args: string): string[] {
  const trimmed = args.trim();
  if (!trimmed) return [];
  return trimmed.toLowerCase().split(/\s+/).filter(Boolean);
}

export async function formatNpmScripts(args: string, workspaceRoot: string): Promise<string> {
  const packagePath = path.join(workspaceRoot, "package.json");
  let source: string;
  try {
    source = await readFile(packagePath, "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return [
        "找不到 package.json：" + packagePath,
        "请在包含 package.json 的工作区根目录运行 /scripts。",
      ].join("\n");
    }
    return [
      "读取 package.json 失败：" + errorMessage(err),
      "路径：" + packagePath,
    ].join("\n");
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch (err) {
    return [
      "package.json 不是有效的 JSON，无法读取 npm scripts。",
      "路径：" + packagePath,
      "错误：" + errorMessage(err),
    ].join("\n");
  }

  if (!isRecord(manifest)) {
    return [
      "package.json 的顶层内容必须是 JSON 对象。",
      "路径：" + packagePath,
    ].join("\n");
  }

  const scripts = manifest.scripts;
  if (scripts === undefined || scripts === null) {
    return "package.json 中没有 scripts 字段，未定义任何 npm scripts。";
  }
  if (!isRecord(scripts)) {
    return "package.json 的 scripts 字段不是对象，无法列出 npm scripts。";
  }

  const entries = Object.entries(scripts);
  if (entries.length === 0) {
    return "package.json 的 scripts 为空，未定义任何 npm scripts。";
  }

  const words = splitFilterWords(args);
  const matched = words.length
    ? entries.filter(([name]) => matchesFilter(name, words))
    : entries;

  if (matched.length === 0) {
    return [
      '没有匹配 "' + args.trim() + '" 的 npm scripts（package.json 中共 ' + entries.length + " 个）。",
      "/scripts 后的参数只按脚本名称做不区分大小写的子串筛选。",
    ].join("\n");
  }

  const width = Math.min(40, Math.max(...matched.map(([name]) => name.length)));
  const lines = matched.map(
    ([name, value]) => "  " + name.padEnd(width) + "  " + formatScriptValue(value),
  );
  const header = words.length
    ? '匹配 "' + args.trim() + '" 的 npm scripts（' + matched.length + "/" + entries.length + " 个）："
    : "package.json 中的 npm scripts（共 " + entries.length + " 个）：";

  return [header, ...lines].join("\n");
}

export function activate(api) {
  api.registerCommand({
    name: "/scripts",
    description: "只读列出工作区 package.json 中的 npm scripts，可按名称做不区分大小写的子串筛选",
    run: (args: string, ctx: { workspaceRoot: string }) => formatNpmScripts(args, ctx.workspaceRoot),
  });
  api.log("已注册 /scripts：只读展示 npm scripts");
}
