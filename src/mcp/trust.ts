import { createHash, randomUUID } from "node:crypto";
import { realpathSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { mcpGrant, saveMcpGrant, type ConfigPatch } from "../core/configStore.ts";
import { stableKey } from "../util/async.ts";
import type { McpServerConfig, McpToolDefinition } from "./client.ts";

const digest = (data: unknown) => createHash("sha256").update(stableKey(data)).digest("hex");

export function mcpIdentity(root: string, name: string, cfg: McpServerConfig) {
  const key = JSON.stringify([realpathSync.native(root), name]);
  const revision = digest([key, cfg]);
  const grant = mcpGrant(key);
  return { key, revision, grant: grant?.revision === revision ? grant : undefined };
}

// Resolve a bare executable through PATH, never implicitly through the checkout.
// Pin the selected program and direct script arguments, not mutable input files.
function launch(root: string, cfg: McpServerConfig) {
  if (cfg.url) return { resolved: cfg, entry: "" };
  if (!cfg.command || !Array.isArray(cfg.args ?? []) || cfg.args?.some(a => typeof a !== "string")) {
    throw new Error("MCP 启动参数无效。");
  }
  const cwd = realpathSync.native(path.resolve(root, cfg.cwd ?? "."));
  const dirs = /[\\/]/.test(cfg.command) ? [cwd] : (process.env.PATH ?? "").split(path.delimiter).filter(d => path.isAbsolute(d));
  const suffixes = process.platform === "win32" ? ["", ".exe", ".com"] : [""];
  const command = dirs.flatMap(dir => suffixes.map(ext => path.resolve(dir, cfg.command! + ext)))
    .find(file => statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!command) throw new Error("找不到 MCP 可执行文件，请检查命令或使用绝对路径。");
  const scripts = (cfg.args ?? []).filter(a => !a.startsWith("-") && /\.(?:[cm]?[jt]s|py|ps1|sh|rb|jar)$/i.test(a));
  const entry = digest([cwd, ...[command, ...scripts].map(arg => {
    const file = path.resolve(cwd, arg);
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    return [realpathSync.native(file), stat.size, stat.mtimeMs,
      stat.size <= 16 * 1024 * 1024 ? createHash("sha256").update(readFileSync(file)).digest("hex") : null];
  })]);
  return { resolved: { ...cfg, command, cwd }, entry };
}

export function changeMcpTrust(root: string, cfg: McpServerConfig, request: NonNullable<ConfigPatch["mcpTrust"]>) {
  const { key, revision } = mcpIdentity(root, request.name, cfg);
  if (request.revision !== revision || typeof request.allow !== "boolean") throw new Error("MCP 配置已变化，请刷新后重新确认。");
  saveMcpGrant(key, request.allow ? { grantId: randomUUID(), revision, entry: launch(root, cfg).entry,
    readOnlyHints: request.readOnlyHints === true } : undefined);
}

export function approvedMcp(root: string, name: string, cfg: McpServerConfig) {
  const { key, grant } = mcpIdentity(root, name, cfg);
  if (!grant) throw new Error("尚未授权此配置。请在设置中确认或使用 --trust-mcp " + name);
  const { entry, resolved } = launch(root, cfg);
  if (entry !== grant.entry) throw new Error("MCP 启动文件已变化，请撤销并重新授权。");
  // Another CLI/UI process may have revoked and re-approved the same config.
  const checkGrant = () => {
    const current = mcpGrant(key);
    if (!current || current.grantId !== grant.grantId || current.revision !== grant.revision ||
        current.entry !== entry || current.readOnlyHints !== grant.readOnlyHints) {
      throw new Error("MCP 授权已失效。");
    }
    return current;
  };
  return { resolved, readOnlyHints: grant.readOnlyHints, verify(tools: McpToolDefinition[]) {
    const current = checkGrant();
    const fingerprint = digest([...tools].sort((a, b) => a.name.localeCompare(b.name)));
    if (current.tools && current.tools !== fingerprint) throw new Error("MCP 工具定义已变化，请核实来源后撤销并重新授权。");
    if (!current.tools) saveMcpGrant(key, { ...current, tools: fingerprint });
    return () => {
      if (checkGrant().tools !== fingerprint) throw new Error("MCP 工具授权已变化，请重新连接。");
    };
  } };
}
