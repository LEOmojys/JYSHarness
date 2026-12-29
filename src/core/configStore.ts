/**
 * App configuration: non-secret settings live in settings.json (project or
 * user scope), API keys live ONLY in ~/.jysharness/secrets.json — never in a
 * project file that might be committed, and never echoed back to the UI.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mcpEndpoint } from "../mcp/http.ts";
import { inferContextWindow, validWindow } from "../context/limits.ts";
export { inferContextWindow };

export type ProviderName = "anthropic" | "openai" | "deepseek" | "compatible" | "mock";

export interface ModelConfig {
  provider: ProviderName;
  model: string;
  baseUrl?: string;
  /** Env var the key may also come from. */
  apiKeyEnv?: string;
  contextWindow: number;
  windowOverride: number;
}

interface WindowSettings {
  provider?: string;
  model?: string;
  contextWindow?: number;
  contextWindows?: Record<string, number>;
}

export function windowKey(provider: string, model: string): string {
  return provider.toLowerCase() + "/" + model.trim();
}

// Resolve legacy scalar settings against the model selected at their own layer.
// A zero entry explicitly opts into automatic sizing over a lower-layer pin.
export function windowOverrides(layers: WindowSettings[]): Record<string, number> {
  const pins: Record<string, number> = Object.create(null);
  let provider = "anthropic", model = "";
  for (const layer of layers) {
    provider = layer.provider || provider;
    model = layer.model ?? model;
    for (const [key, value] of Object.entries(layer.contextWindows ?? {})) {
      if (value === 0 || validWindow(value)) pins[key] = value;
    }
    if (layer.contextWindow === 0 || validWindow(layer.contextWindow)) {
      const key = windowKey(provider, model || PROVIDER_DEFAULTS[provider as ProviderName]?.model || "");
      pins[key] = layer.contextWindow;
    }
  }
  return pins;
}

export function validateBudgetSettings(patch: WindowSettings & { maxTokens?: number; maxDelegations?: number; taskTokenBudget?: number }): string | undefined {
  if (patch.maxDelegations !== undefined && (!Number.isSafeInteger(patch.maxDelegations) || patch.maxDelegations < 0))
    return "maxDelegations 必须是非负整数。";
  if (patch.taskTokenBudget !== undefined && (!Number.isSafeInteger(patch.taskTokenBudget) || patch.taskTokenBudget < 0))
    return "taskTokenBudget 必须是非负整数，填 0 恢复自动设置。";
  if (patch.contextWindow !== undefined && patch.contextWindow !== 0 && !validWindow(patch.contextWindow))
    return "上下文窗口须为至少 2,000 的整数，填 0 恢复自动设置。";
  if (patch.maxTokens !== undefined && (!Number.isSafeInteger(patch.maxTokens) || patch.maxTokens < 1))
    return "最大输出 Token 数必须是正整数。";
}

/** 推理强度。DeepSeek 兼容端点接受 none/minimal/low/medium/high/xhigh/ultra/max。 */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "ultra" | "max";

export interface BehaviorConfig {
  permissionMode: string;
  approvalPolicy: "ask" | "never";
  autoApproveEdits: boolean;
  sandboxMode: string;
  maxTurns: number;
  maxTokens: number;
  maxDelegations?: number;
  taskTokenBudget?: number;
  temperature: number;
  /** 推理强度（留空 = 用端点默认）。 */
  reasoningEffort?: ReasoningEffort;
  /** 主模型不可用时切过去的模型（空 = 不切换）。 */
  fallbackModel?: string;
  /** 子 Agent 用的模型（空 = 跟随主模型）。 */
  subagentModel?: string;
  enableSubagent: boolean;
}

export interface McpServerView {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  url?: string;
  auth?: boolean;
  images?: boolean;
}

export interface AppConfig {
  model: ModelConfig;
  behavior: BehaviorConfig;
  mcpServers: McpServerView[];
  mcpScope?: "user" | "workspace" | "local";
  /** Where settings were read from (for display). */
  sources: string[];
}

export interface ConfigPatch {
  scope?: "user" | "workspace";
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  /** Only sent when the user types a new key. */
  apiKey?: string;
  /** Zero clears the pin. An omitted field leaves current settings untouched. */
  contextWindow?: number;
  permissionMode?: string;
  approvalPolicy?: "ask" | "never";
  autoApproveEdits?: boolean;
  sandboxMode?: string;
  maxTurns?: number;
  maxTokens?: number;
  temperature?: number;
  /** 空串表示"用端点默认"（清除已保存的档位）。 */
  reasoningEffort?: ReasoningEffort | "";
  fallbackModel?: string;
  subagentMaxTurns?: number;
  maxDelegations?: number;
  taskTokenBudget?: number;
  subagentModel?: string;
  subagentTimeoutMs?: number;
  enableSubagent?: boolean;
  mcpServers?: (Partial<McpServerView> & { name: string; token?: string })[];
  mcpTrust?: { name: string; revision: string; allow: boolean; readOnlyHints?: boolean };
}

export const PROVIDER_DEFAULTS: Record<ProviderName, { model: string; baseUrl: string; keyEnv: string }> = {
  anthropic: { model: "claude-sonnet-4-5", baseUrl: "https://api.anthropic.com", keyEnv: "ANTHROPIC_API_KEY" },
  openai: { model: "gpt-4.1", baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY" },
  deepseek: { model: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1", keyEnv: "DEEPSEEK_API_KEY" },
  compatible: { model: "", baseUrl: "", keyEnv: "OPENAI_API_KEY" },
  mock: { model: "mock-1", baseUrl: "", keyEnv: "" },
};

/** Brand config directories. The legacy name is kept for one-way migration. */
export const CONFIG_DIR = ".jysharness";
export const LEGACY_CONFIG_DIR = ".mini-harness";

/**
 * Config home: HARNESS_HOME lets tests (and portable installs) redirect it.
 * On first run after the rename we move ~/.mini-harness over so existing
 * favorites, rules and API keys survive.
 */
export function configHome(): string {
  if (process.env.HARNESS_HOME && process.env.HARNESS_HOME.trim()) {
    return path.resolve(process.env.HARNESS_HOME);
  }
  const next = path.join(os.homedir(), CONFIG_DIR);
  const legacy = path.join(os.homedir(), LEGACY_CONFIG_DIR);
  if (!existsSync(next) && existsSync(legacy)) {
    try {
      renameSync(legacy, next);
    } catch {
      // Locked or read-only: keep using the old directory rather than losing data.
      return legacy;
    }
  }
  return next;
}

/** 机器级策略层：企业/管理员下发，优先级最高。 */
export function managedSettingsPath(): string {
  const override = process.env.JYS_MANAGED_SETTINGS;
  if (override && override.trim()) return path.resolve(override);
  const base = process.platform === "win32" ? process.env.ProgramData || "C:/ProgramData" : "/etc";
  return path.join(base, "jysharness", "settings.json");
}

/** 项目本地覆盖层：不进版本库的个人覆盖（.gitignore 里通常忽略）。 */
export function localSettingsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, CONFIG_DIR, "settings.local.json");
}

export function userSettingsPath(): string {
  return path.join(configHome(), "settings.json");
}

export function userSecretsPath(): string {
  return path.join(configHome(), "secrets.json");
}

export function workspaceSettingsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, CONFIG_DIR, "settings.json");
}

/** Pre-rename location, still read when the new file has not been created yet. */
export function legacyWorkspaceSettingsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, LEGACY_CONFIG_DIR, "settings.json");
}

/** Prefer the current file, fall back to the legacy one, else the new path. */
export function resolveWorkspaceSettingsPath(workspaceRoot: string): string {
  const next = workspaceSettingsPath(workspaceRoot);
  if (existsSync(next)) return next;
  const legacy = legacyWorkspaceSettingsPath(workspaceRoot);
  return existsSync(legacy) ? legacy : next;
}

function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    // 损坏时先把原件改名留档，再返回空对象。
    //
    // 直接返回 {} 是最危险的做法：下一次保存（设置面板、rememberWorkspace、
    // writeSecret）会以 {} 为基准写回，把 model / permissions / mcpServers /
    // 其余厂商的 Key 一次清空。留一份 .corrupt-* 至少还能手工恢复。
    try {
      renameSync(file, file + ".corrupt-" + Date.now());
    } catch (err) {
      // 备份失败时必须拒绝读写：返回 {} 会让后续 save 以空对象覆盖损坏原件。
      throw new Error("配置文件损坏且无法备份，已拒绝覆盖：" + file + "（" + (err instanceof Error ? err.message : String(err)) + ")");
    }
    return {};
  }
}

function writeJson(file: string, data: unknown, privateFile = false): void {
  mkdirSync(path.dirname(file), { recursive: true });
  // 原子替换：直接 writeFileSync 中途崩溃会留下半截 JSON，而半截 JSON 会被
  // readJson 当成损坏（见上面的留档逻辑）—— 一次崩溃就丢整份配置。
  const tmp = file + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  if (privateFile) {
    try {
      chmodSync(tmp, 0o600);
    } catch {
      /* best effort: Windows ACLs ignore POSIX modes */
    }
  }
  renameSync(tmp, file);
}

/** Keys are stored per provider and never returned by the API. */
export function readSecrets(): Record<string, string> {
  const raw = readJson(userSecretsPath()) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === "string") out[k] = v;
  return out;
}

// Bind the secret to the full endpoint and server name. Never resolve a
// project-supplied environment variable or pass credentials across redirects.
export function mcpToken(name: string, url: string): string {
  const tokens = readJson(userSecretsPath()).mcpTokens as Record<string, string> | undefined;
  const token = tokens?.[JSON.stringify([name, mcpEndpoint(url)])];
  if (typeof token !== "string" || !token) throw new Error("此 MCP 地址未配置令牌，请重新填写。");
  return token;
}

// The project must never be able to grant itself permission to launch code.
export interface McpGrant { revision: string; entry: string; readOnlyHints: boolean; tools?: string; grantId?: string }
export function mcpGrant(key: string): McpGrant | undefined {
  return (readJson(userSecretsPath()).mcpGrants as Record<string, McpGrant> | undefined)?.[key];
}
export function saveMcpGrant(key: string, grant?: McpGrant): void {
  const secrets = readJson(userSecretsPath());
  secrets.mcpGrants = { ...(secrets.mcpGrants as object), [key]: grant };
  writeJson(userSecretsPath(), secrets, true);
}

// Keep reviewed project skill hashes outside the checkout, like MCP grants.
export function skillGrants(root: string): Record<string, string> {
  const grants = readJson(userSecretsPath()).skillGrants as Record<string, Record<string, string>> | undefined;
  return { ...grants?.[root] };
}

export function saveSkillGrants(root: string, grants: Record<string, string>): void {
  const secrets = readJson(userSecretsPath());
  secrets.skillGrants = { ...(secrets.skillGrants as object), [root]: grants };
  writeJson(userSecretsPath(), secrets, true);
}

export function writeSecret(provider: string, apiKey: string, baseUrl?: string): void {
  const secrets = readJson(userSecretsPath());
  const endpoints = { ...(secrets.modelEndpoints as Record<string, string> | undefined) };
  if (apiKey.trim() && baseUrl) endpoints[provider] = baseUrl.trim().replace(/\/+$/, "");
  else delete endpoints[provider];
  secrets.modelEndpoints = endpoints;
  if (apiKey.trim()) secrets[provider] = apiKey.trim();
  else delete secrets[provider];
  writeJson(userSecretsPath(), secrets, true);
}

/** A project's settings must never nominate a destination or an environment
 * variable for automatic discovery using the user's saved credentials. */
export function discoveryKey(provider: ProviderName, baseUrl: string): string | null {
  if (!Object.hasOwn(PROVIDER_DEFAULTS, provider) || typeof baseUrl !== "string") return null;
  const user = readJson(userSettingsPath());
  const defaults = PROVIDER_DEFAULTS[provider];
  const local = readJson(userSecretsPath());
  const bound = (local.modelEndpoints as Record<string, string> | undefined)?.[provider];
  const userUrl = user.provider === provider && typeof user.baseUrl === "string" ? user.baseUrl : "";
  const saved = typeof local[provider] === "string" && !!local[provider];
  const expected = saved && bound ? bound : userUrl || defaults.baseUrl;
  const requested = (baseUrl.trim() || defaults.baseUrl).replace(/\/+$/, "");
  if (!expected || expected.replace(/\/+$/, "") !== requested) return null;
  if (saved) return local[provider] as string;
  const env = user.provider === provider && typeof user.apiKeyEnv === "string" ? user.apiKeyEnv : defaults.keyEnv;
  if (provider === "compatible" && !user.apiKeyEnv) return null;
  return process.env[env] || null;
}

export function maskKey(key: string | undefined): string | null {
  if (!key) return null;
  if (key.length <= 8) return "****";
  return key.slice(0, 4) + "…" + key.slice(-4);
}

export function resolveApiKey(provider: string, apiKeyEnv?: string): { key: string | null; from: "secrets" | "env" | "none" } {
  const secrets = readSecrets();
  if (secrets[provider]) return { key: secrets[provider], from: "secrets" };
  const envName = apiKeyEnv || PROVIDER_DEFAULTS[provider as ProviderName]?.keyEnv;
  if (envName && process.env[envName]) return { key: process.env[envName]!, from: "env" };
  return { key: null, from: "none" };
}

export interface ReadConfigOptions {
  workspaceRoot: string;
  /** Values already in effect for this process (CLI flags win over files). */
  overrides?: { provider?: string; model?: string; baseUrl?: string; apiKeyEnv?: string };
}

export function readAppConfig(opts: ReadConfigOptions): AppConfig {
  // 优先级（低 -> 高）：用户全局 < 项目共享 < 项目本地 < CLI 参数 < 机器策略。
  // 机器策略放最后是刻意的：企业下发的东西不该被本地 flag 绕开。
  const user = readJson(userSettingsPath());
  const project = readJson(resolveWorkspaceSettingsPath(opts.workspaceRoot));
  const local = readJson(localSettingsPath(opts.workspaceRoot));
  const managed = readJson(managedSettingsPath());
  const overrides = opts.overrides ?? {};
  const cli: Record<string, unknown> = {};
  if (overrides.provider) cli.provider = overrides.provider;
  if (overrides.model) cli.model = overrides.model;
  if (overrides.baseUrl) cli.baseUrl = overrides.baseUrl;
  if (overrides.apiKeyEnv) cli.apiKeyEnv = overrides.apiKeyEnv;

  const sources: string[] = [];
  if (Object.keys(user).length) sources.push(userSettingsPath());
  if (Object.keys(project).length) sources.push(resolveWorkspaceSettingsPath(opts.workspaceRoot));
  if (Object.keys(local).length) sources.push(localSettingsPath(opts.workspaceRoot));
  if (Object.keys(managed).length) sources.push(managedSettingsPath());
  const merged = { ...user, ...project, ...local, ...cli, ...managed } as Record<string, any>;

  const provider = (merged.provider ?? "anthropic") as ProviderName;
  const defaults = PROVIDER_DEFAULTS[provider] ?? PROVIDER_DEFAULTS.anthropic;

  const model = String(merged.model || defaults.model);
  const windowOverride = windowOverrides([user, project, local, cli, managed])[windowKey(provider, model)] ?? 0;
  const contextWindow = windowOverride || inferContextWindow(model);
  // Match loadSettings: the managed policy layer supplies permissions, not commands.
  const mcpLayer = Object.hasOwn(local, "mcpServers") ? local : Object.hasOwn(project, "mcpServers") ? project : user;
  const mcpRaw = (mcpLayer.mcpServers ?? {}) as Record<string, any>;
  const mcpServers: McpServerView[] = Object.entries(mcpRaw).map(([name, cfg]) => ({
    name,
    command: String(cfg?.command ?? ""),
    args: Array.isArray(cfg?.args) ? cfg.args.map(String) : [],
    env: {},
    ...(cfg?.cwd ? { cwd: String(cfg.cwd) } : {}),
    ...(cfg?.url ? { url: String(cfg.url), auth: cfg.auth === true } : {}),
    images: cfg?.images === true,
  }));

  return {
    model: {
      provider,
      model,
      baseUrl: merged.baseUrl ?? defaults.baseUrl,
      apiKeyEnv: merged.apiKeyEnv ?? defaults.keyEnv,
      contextWindow, windowOverride,
    },
    behavior: {
      permissionMode: merged.permissionMode ?? "default",
      approvalPolicy: merged.approvalPolicy ?? "ask",
      autoApproveEdits: merged.autoApproveEdits === true,
      sandboxMode: merged.sandboxMode ?? "workspace-write",
      maxTurns: Number(merged.maxTurns ?? 60),
      maxTokens: Number(merged.maxTokens ?? 8192),
      maxDelegations: merged.maxDelegations ?? 8,
      taskTokenBudget: merged.taskTokenBudget,
      temperature: Number(merged.temperature ?? 0.2),
      reasoningEffort:
        typeof merged.reasoningEffort === "string" && merged.reasoningEffort
          ? (merged.reasoningEffort as ReasoningEffort)
          : undefined,
      fallbackModel: typeof merged.fallbackModel === "string" ? merged.fallbackModel : undefined,
      subagentModel: typeof merged.subagentModel === "string" ? merged.subagentModel : undefined,
      enableSubagent: merged.enableSubagent !== false,
    },
    mcpServers,
    mcpScope: mcpLayer === local ? "local" : mcpLayer === project ? "workspace" : "user",
    sources,
  };
}

/**
 * Persist a patch. Secrets always go to the user-level secrets file; model and
 * behaviour settings go to the chosen scope (workspace by default).
 */
export function saveAppConfig(workspaceRoot: string, patch: ConfigPatch, active?: { provider: string; model: string }): AppConfig {
  const error = validateBudgetSettings(patch);
  if (error) throw new Error(error);
  const scope = patch.scope === "user" ? "user" : "workspace";
  const file = scope === "user" ? userSettingsPath() : workspaceSettingsPath(workspaceRoot);
  const current = readJson(file);
  const existingProviders = ((current.mcpServers as Record<string, any>) ?? {});

  if (patch.contextWindow !== undefined || patch.model !== undefined || patch.provider) {
    const inherited = scope === "user" ? {} : readJson(userSettingsPath());
    const previous = { ...inherited, ...current } as WindowSettings;
    const pins = { ...((current.contextWindows as Record<string, number>) ?? {}) };
    const oldProvider = previous.provider || "anthropic";
    const oldModel = previous.model || PROVIDER_DEFAULTS[oldProvider as ProviderName]?.model || "";
    if (current.contextWindow === 0 || validWindow(current.contextWindow)) {
      pins[windowKey(oldProvider, oldModel)] = current.contextWindow;
      delete current.contextWindow;
    }
    if (patch.contextWindow !== undefined) {
      const provider = patch.provider || active?.provider || oldProvider;
      const model = (patch.model ?? (patch.provider ? previous.model : active?.model) ?? previous.model)
        || PROVIDER_DEFAULTS[provider as ProviderName]?.model || "";
      pins[windowKey(provider, model)] = patch.contextWindow;
    }
    if (Object.keys(pins).length) current.contextWindows = pins;
  }
  delete current.contextBudget; // Retire the old cap only in the scope being saved.
  if (patch.provider) current.provider = patch.provider;
  if (patch.model !== undefined) current.model = patch.model;
  if (patch.baseUrl !== undefined) current.baseUrl = patch.baseUrl;
  if (patch.apiKeyEnv !== undefined) current.apiKeyEnv = patch.apiKeyEnv;
  if (patch.permissionMode) current.permissionMode = patch.permissionMode;
  if (patch.approvalPolicy) current.approvalPolicy = patch.approvalPolicy;
  if (patch.autoApproveEdits !== undefined) current.autoApproveEdits = patch.autoApproveEdits;
  if (patch.sandboxMode) current.sandboxMode = patch.sandboxMode;
  if (patch.maxTurns !== undefined) current.maxTurns = patch.maxTurns;
  if (patch.maxTokens !== undefined) current.maxTokens = patch.maxTokens;
  if (patch.maxDelegations !== undefined) current.maxDelegations = patch.maxDelegations;
  if (patch.taskTokenBudget !== undefined) current.taskTokenBudget = patch.taskTokenBudget;
  if (patch.temperature !== undefined) current.temperature = patch.temperature;
  if (patch.reasoningEffort !== undefined) current.reasoningEffort = patch.reasoningEffort;
  if (patch.fallbackModel !== undefined) current.fallbackModel = patch.fallbackModel;
  if (patch.enableSubagent !== undefined) current.enableSubagent = patch.enableSubagent;

  if (patch.mcpServers) {
    const next: Record<string, unknown> = Object.create(null);
    const tokens: Record<string, string> = {};
    for (const server of patch.mcpServers) {
      if (!server.name && !server.url && !server.command && !server.token) continue;
      if (!server.name || next[server.name] || !/^[\w.-]+$/.test(server.name) || server.name.includes("__")) throw new Error("MCP 名称为空、重复或无效");
      if (!!server.command === !!server.url) throw new Error("请填写 MCP 命令或 URL，二选一。");
      const images = server.images === true ? { images: true } : {};
      if (server.url) {
        const url = mcpEndpoint(server.url);
        const token = server.token?.trim();
        if (token) {
          if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("无效的 MCP 令牌");
          tokens[JSON.stringify([server.name, url])] = token;
        } else if (server.auth) mcpToken(server.name, url);
        next[server.name] = { url, auth: !!token || server.auth === true, ...images };
      } else {
        if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some(a => typeof a !== "string"))) throw new Error("MCP 参数需要字符串数组");
        const prev = existingProviders[server.name];
        const env = prev?.command === server.command && JSON.stringify(prev.args ?? []) === JSON.stringify(server.args ?? []) &&
          prev.cwd === server.cwd ? prev.env : undefined;
        next[server.name] = { command: server.command, args: server.args, cwd: server.cwd, ...images,
          ...(env ? { env } : {}), ...(Object.keys(server.env ?? {}).length ? { env: server.env } : {}) };
      }
    }
    if (Object.keys(tokens).length) {
      const secrets = readJson(userSecretsPath());
      secrets.mcpTokens = { ...(secrets.mcpTokens as object), ...tokens };
      writeJson(userSecretsPath(), secrets, true);
    }
    current.mcpServers = next;
  }

  writeJson(file, current);
  const config = readAppConfig({ workspaceRoot });
  if (patch.apiKey !== undefined && patch.provider) {
    const endpoint = patch.baseUrl ?? (patch.provider === config.model.provider ? config.model.baseUrl : undefined);
    writeSecret(patch.provider, patch.apiKey, endpoint || PROVIDER_DEFAULTS[patch.provider as ProviderName]?.baseUrl);
  }
  return config;
}

/** Everything the settings UI needs, with no secret material. */
export function describeConfig(workspaceRoot: string, overrides?: ReadConfigOptions["overrides"]) {
  const config = readAppConfig({ workspaceRoot, overrides });
  const resolved = resolveApiKey(config.model.provider, config.model.apiKeyEnv);
  return {
    ...config,
    key: {
      present: Boolean(resolved.key),
      from: resolved.from,
      hint: maskKey(resolved.key ?? undefined),
    },
    defaults: PROVIDER_DEFAULTS,
  };
}
