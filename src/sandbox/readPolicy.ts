import path from "node:path";
import { realpathSync } from "node:fs";
import { configHome } from "../core/configStore.ts";
import type { PermissionDecision } from "../permissions/engine.ts";

// Classify names without opening the file. A link and its target must both pass.
function tier(file: string): "deny" | "ask" | "ordinary" {
  const name = path.basename(file).toLowerCase();
  const parent = path.dirname(file);
  const dir = path.basename(parent).toLowerCase();
  if (/^secrets\.json(?:\.corrupt-.*|\.\d+\.tmp)?$/.test(name)) {
    if ([".jysharness", ".mini-harness", ".harness"].includes(dir)) return "deny";
    const home = process.env.HARNESS_HOME;
    if (home?.trim()) {
      if (path.relative(path.resolve(home), parent) === "") return "deny";
      try {
        if (path.relative(realpathSync.native(home), parent) === "") return "deny";
      } catch {
        // A missing config home has no credential store to read.
      }
    }
  }
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/.test(name) ||
      /\.(?:key|p12|pfx|ppk)$/.test(name) ||
      [".netrc", "_netrc", ".git-credentials"].includes(name) ||
      (dir === ".aws" && name === "credentials") ||
      (dir === ".ssh" && !name.endsWith(".pub") && !["config", "known_hosts", "authorized_keys"].includes(name))) {
    return "deny";
  }
  if (/^\.env(?:[.-]|$)/.test(name) || /\.(?:env|pem)$/.test(name) ||
      /^(?:secrets?|credentials)(?:\.[\w-]+)*\.(?:json|toml|ya?ml|ini)$/.test(name) ||
      [".npmrc", ".pypirc", ".yarnrc.yml", ".ssh", ".aws", ".kube"].includes(name) ||
      (dir === ".kube" && name === "config") || (dir === ".docker" && name === "config.json")) return "ask";
  return "ordinary";
}

// Shared by file tools, recursive searches, project documents and Web preview.
// Fast name checks keep ordinary directory walks free of config lookups.
function memoryFile(file: string): boolean {
  const name = file.split(path.sep).join("/");
  if (/\/\.harness\/memory\.md(?:\/|$)/i.test(name)) return true;
  if (!/\/memory-trust(?:\/|$)/i.test(name)) return false;
  const home = configHome();
  const inside = (base: string) => {
    const rel = path.relative(path.join(base, "memory-trust"), file);
    return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
  };
  if (inside(home)) return true;
  try { return inside(realpathSync.native(home)); } catch { return false; }
}

export function protectedRead(requested: string, resolved: string): PermissionDecision | null {
  for (const file of [requested, resolved]) {
    if (!/(?:^|[\\/])tool-results(?:[\\/]|$)/i.test(file)) continue;
    const dir = path.join(configHome(), "tool-results");
    const inside = (base: string) => {
      const rel = path.relative(base, file);
      return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
    };
    let protectedCache = inside(dir);
    try { protectedCache ||= inside(realpathSync.native(dir)); } catch { /* cache may not exist */ }
    if (protectedCache) return { behavior: "deny", reason: "hardcoded_deny",
      message: "请通过 ReadToolResult 在所属会话中回查工具结果。" };
  }
  if (memoryFile(requested) || (requested !== resolved && memoryFile(resolved))) return {
    behavior: "deny", reason: "hardcoded_deny",
    message: "记忆审批记录仅供宿主使用。请通过 Memory 工具管理项目记忆。",
  };
  const a = tier(requested);
  const b = requested === resolved ? a : tier(resolved);
  if (a === "deny" || b === "deny") return {
    behavior: "deny", reason: "credential_deny", message: "禁止通过文件工具访问私钥或凭据存储。",
  };
  if (a === "ask" || b === "ask") return {
    behavior: "ask", reason: "sensitive_read", message: "可能包含敏感配置，仅可单次批准。已识别的凭据会脱敏，其他内容可能发送给模型。",
  };
  return null;
}
