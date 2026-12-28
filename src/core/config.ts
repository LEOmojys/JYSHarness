/**
 * Settings hierarchy (ch.9). Lowest priority first:
 *   user (~/.jysharness/settings.json)
 *   -> project (.jysharness/settings.json)
 *   -> local   (.jysharness/settings.local.json, gitignored)
 *   -> CLI flags -> managed permission settings
 * Permission rules accumulate with their source attached, so the UI can say
 * *which* layer decided.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isSandboxMode, type SandboxMode } from "../sandbox/paths.ts";
import { isApprovalPolicy, isPermissionMode, type ApprovalPolicy, type PermissionMode } from "../permissions/engine.ts";
import { addRules, emptyRuleSet, parseRule, type RuleSet, type RuleSource } from "../permissions/rules.ts";
import type { CompactionConfig } from "../context/compaction.ts";
import { validateHooks, type HookDefinition, type HookEvent } from "../hooks/hooks.ts";
import { CONFIG_DIR, LEGACY_CONFIG_DIR, configHome, managedSettingsPath, windowKey, windowOverrides, PROVIDER_DEFAULTS, type ProviderName, validateBudgetSettings } from "./configStore.ts";

/**
 * 推理强度（定义在 configStore，UI 与持久化共用同一套取值）。
 * 端点接受 none/minimal/low/medium/high/xhigh/ultra/max。
 */
export type { ReasoningEffort } from "./configStore.ts";
import type { ReasoningEffort } from "./configStore.ts";

export interface HarnessSettings {
  provider?: ProviderName;
  model?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  permissionMode?: PermissionMode;
  approvalPolicy?: ApprovalPolicy;
  autoApproveEdits?: boolean;
  sandboxMode?: SandboxMode;
  maxTurns?: number;
  maxTokens?: number;
  /** Model context window; 0/undefined = infer from the model name. */
  contextWindow?: number;
  contextWindows?: Record<string, number>;
  temperature?: number;
  /** 推理强度；留空 = 端点默认（实测偏长）。常用 low / high / max。 */
  reasoningEffort?: ReasoningEffort;
  /** 备用模型：主模型认证失败/限流耗尽/5xx 时切一次（同一 provider）。 */
  fallbackModel?: string;
  /** 子 Agent 的轮次上限（默认 25）。 */
  subagentMaxTurns?: number;
  /** Per user message, independent of parallelism. */
  maxDelegations?: number;
  taskTokenBudget?: number;
  /** 子 Agent 使用的模型（留空 = 与主 Agent 相同）。 */
  subagentModel?: string;
  /** 子 Agent 的硬超时毫秒数（默认 600000 = 10 分钟）。 */
  subagentTimeoutMs?: number;
  enableSubagent?: boolean;
  permissions?: { allow?: string[]; deny?: string[]; ask?: string[] };
  hooks?: Partial<Record<HookEvent, HookDefinition[]>>;
  compaction?: Partial<CompactionConfig>;
  /** MCP servers to spawn over stdio. Tools appear as mcp__<server>__<tool>. */
  mcpServers?: Record<
    string,
    { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  >;
}

const policyFields = ["permissionMode", "sandboxMode", "approvalPolicy", "autoApproveEdits"] as const;
export type ManagedPermissions = Pick<HarnessSettings, typeof policyFields[number]>;

export interface LoadedSettings {
  settings: HarnessSettings;
  managedPermissions: ManagedPermissions;
  rules: RuleSet;
  sources: string[];
  /** 配置里的问题（例如写错的 hook）：加载时就告诉用户，而不是运行时炸。 */
  warnings: string[];
}

function readJson(abs: string): HarnessSettings | null {
  if (!existsSync(abs)) return null;
  try {
    return JSON.parse(readFileSync(abs, "utf8")) as HarnessSettings;
  } catch (e) {
    throw new Error("invalid settings JSON at " + abs + ": " + (e instanceof Error ? e.message : e));
  }
}

export function settingsPaths(workspaceRoot: string): { abs: string; source: RuleSource }[] {
  const project = path.join(workspaceRoot, CONFIG_DIR, "settings.json");
  const legacyProject = path.join(workspaceRoot, LEGACY_CONFIG_DIR, "settings.json");
  return [
    { abs: path.join(configHome(), "settings.json"), source: "user" },
    // Pre-rename project files keep working until the new one is written.
    { abs: existsSync(project) || !existsSync(legacyProject) ? project : legacyProject, source: "project" },
    { abs: path.join(workspaceRoot, CONFIG_DIR, "settings.local.json"), source: "local" },
  ];
}

export function loadSettings(workspaceRoot: string, cliOverrides: HarnessSettings = {}): LoadedSettings {
  const rules = emptyRuleSet();
  const sources: string[] = [];
  let merged: HarnessSettings = {};
  const layers: HarnessSettings[] = [];

  function collectRules(settings: HarnessSettings, source: RuleSource): void {
    const incoming = settings.permissions;
    if (incoming === undefined) return;
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
      throw new Error(source + " permissions must be an object");
    }
    for (const behavior of ["allow", "deny", "ask"] as const) {
      const entries = incoming[behavior];
      if (entries === undefined) continue;
      if (!Array.isArray(entries)) throw new Error(source + " permissions." + behavior + " must be an array");
      for (const [index, value] of entries.entries()) {
        const rule = typeof value === "string" ? parseRule(value, behavior, source) : null;
        if (!rule) throw new Error("Invalid " + source + " permissions." + behavior + "[" + index + "]");
        addRules(rules, [rule]);
      }
    }
  }

  for (const { abs, source } of settingsPaths(workspaceRoot)) {
    const s = readJson(abs);
    if (!s) continue;
    layers.push(s);
    sources.push(abs);
    collectRules(s, source);
    merged = {
      ...merged,
      ...s,
      permissions: {
        allow: [...(merged.permissions?.allow ?? []), ...(s.permissions?.allow ?? [])],
        deny: [...(merged.permissions?.deny ?? []), ...(s.permissions?.deny ?? [])],
        ask: [...(merged.permissions?.ask ?? []), ...(s.permissions?.ask ?? [])],
      },
      hooks: mergeHooks(merged.hooks, s.hooks),
    };
  }

  collectRules(cliOverrides, "cli");
  if (cliOverrides.permissions) sources.push("<cli>");
  // Keep the runtime in sync with the settings panel. A project file cannot
  // mark itself managed. Read only permission fields and rules from this layer.
  const policyPath = managedSettingsPath();
  const policy = readJson(policyPath);
  const managedPermissions: ManagedPermissions = {};
  if (policy) {
    sources.push(policyPath);
    collectRules(policy, "policy");
    for (const key of policyFields) {
      if (Object.hasOwn(policy, key)) Object.assign(managedPermissions, { [key]: policy[key] });
    }
  }
  const final: HarnessSettings = { ...merged, ...cliOverrides, ...managedPermissions };
  delete (final as { contextBudget?: unknown }).contextBudget;
  const budgetError = validateBudgetSettings(final);
  if (budgetError) throw new Error(budgetError);
  const provider = final.provider ?? "anthropic";
  const model = final.model || process.env.HARNESS_MODEL || PROVIDER_DEFAULTS[provider]?.model || "";
  const pins = windowOverrides([...layers, cliOverrides]);
  if (Object.keys(pins).length) {
    final.contextWindows = pins;
    final.contextWindow = pins[windowKey(provider, model)] ?? 0;
  }
  if (final.permissionMode !== undefined && !isPermissionMode(final.permissionMode)) throw new Error("Invalid permissionMode");
  if (final.sandboxMode !== undefined && !isSandboxMode(final.sandboxMode)) throw new Error("Invalid sandboxMode");
  if (final.approvalPolicy !== undefined && !isApprovalPolicy(final.approvalPolicy)) throw new Error("Invalid approvalPolicy");
  if (final.autoApproveEdits !== undefined && typeof final.autoApproveEdits !== "boolean") throw new Error("Invalid autoApproveEdits");

  // 钩子是数据驱动的扩展点：配置写错必须在这里暴露，而不是等第一次工具调用才炸。
  const validated = validateHooks(final.hooks);
  final.hooks = validated.hooks;
  const warnings = validated.problems.map((msg) => "hooks:" + msg);

  return { settings: final, managedPermissions, rules, sources, warnings };
}

function mergeHooks(
  a: Partial<Record<HookEvent, HookDefinition[]>> | undefined,
  b: Partial<Record<HookEvent, HookDefinition[]>> | undefined,
): Partial<Record<HookEvent, HookDefinition[]>> {
  const out = { ...(a ?? {}) } as Record<string, unknown>;
  for (const [event, defs] of Object.entries(b ?? {})) {
    // 非数组（例如把数组写成了字符串）原样保留，交给 validateHooks 报错。
    // 直接展开字符串会把 "abc" 变成 ["a","b","c"]，症状完全看不出病因。
    if (!Array.isArray(defs)) {
      out[event] = defs;
      continue;
    }
    const existing = Array.isArray(out[event]) ? (out[event] as HookDefinition[]) : [];
    out[event] = [...existing, ...defs];
  }
  return out as Partial<Record<HookEvent, HookDefinition[]>>;
}

export function defaultSettings(): HarnessSettings {
  return {
    provider: "anthropic",
    model: process.env.HARNESS_MODEL ?? "claude-sonnet-4-5",
    permissionMode: "default",
    sandboxMode: "workspace-write",
    maxTurns: 60,
    maxTokens: 8192,
    temperature: 0.2,
    enableSubagent: true,
  };
}
