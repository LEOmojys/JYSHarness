/**
 * Local HTTP + SSE server. Multi-session: every session gets its own loop,
 * approval queue and event namespace; the UI subscribes once and filters.
 *
 * Security: loopback bind, Origin check, workspace-contained file API.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { HttpError, json, listenHttp, readJson, serveStatic, text } from "./http.ts";
import { TurnQueue, type TurnTicket } from "./turnQueue.ts";
import { readFile, readdir, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Session } from "../core/session.ts";
import type { ApprovalOutcome, HarnessEvent } from "../core/query.ts";
import { ordinaryPrompt, isApprovalPolicy, isPermissionMode, type PermissionDecision } from "../permissions/engine.ts";
import { formatRule } from "../permissions/rules.ts";
import { realResolve, isInside, sandboxEnforcement, isSandboxMode } from "../sandbox/paths.ts";
import { protectedRead } from "../sandbox/readPolicy.ts";
import { redactSecrets } from "../util/redact.ts";
import { loadSettings } from "../core/config.ts";
import { approvedMcp, changeMcpTrust, mcpIdentity } from "../mcp/trust.ts";
import { McpClient } from "../mcp/client.ts";
import { changeProjectFile, previewProjectSkill, reviewProjectSkills } from "../core/skills.ts";
import { pluginDestination } from "../plugins/manager.ts";
import { lstatSync, mkdtempSync, renameSync } from "node:fs";
import { isValidRule, readRuleArrays, writeRuleArrays, type RuleArrays } from "../core/ruleStore.ts";
import { describeHooks } from "../hooks/hooks.ts";
import { describeConfig, discoveryKey, readAppConfig, resolveApiKey, saveAppConfig, validateBudgetSettings, type ConfigPatch, type ProviderName } from "../core/configStore.ts";
import type { ModelProvider } from "../providers/types.ts";
import { CatalogError, ModelCatalog, modelsEndpoint } from "../providers/modelCatalog.ts";
import { connectMcpServers, type McpRuntime } from "../mcp/index.ts";
import { inspectPlugins, loadPlugins, setPluginEnabled } from "../plugins/loader.ts";
import { shutdownHost, shutdownHosts } from "../plugins/host/client.ts";
import type { PluginLoadResult } from "../plugins/types.ts";
import { createWorktree, listWorktrees, mainRepositoryRoot, removeWorktree } from "../core/worktrees.ts";
import { parsePluginAsset, parsePluginRoute, pipeAsset, resolveAssetPath } from "../plugins/http.ts";
import { pluginPanelDirs, type PanelDecl } from "../plugins/panels.ts";
import { findPluginCommand } from "../plugins/commands.ts";
import { spawn } from "node:child_process";
import {
  browseDirectories,
  listFavoriteEntries,
  listRecentEntries,
  rememberWorkspace,
  setFavorite,
  validateWorkspace,
} from "../core/workspaces.ts";
import type { Logger } from "../util/log.ts";

const CLI_MAIN = fileURLToPath(new URL("../cli/main.ts", import.meta.url));

/** Run the CLI in-process-equivalent (separate node) and resolve with its exit code. */
function runCli(argv: string[]): Promise<{ code: number; error: string }> {
  return new Promise((resolve) => {
    try {
      const child = spawn(process.execPath, [CLI_MAIN, ...argv], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } });
      let error = "";
      child.stderr.setEncoding("utf8").on("data", chunk => { error = (error + chunk).slice(-800); });
      child.on("error", () => resolve({ code: 1, error: "无法启动插件管理命令" }));
      child.on("close", code => resolve({ code: code ?? 1, error: redactSecrets(error.trim()) }));
    } catch {
      resolve({ code: 1, error: "无法启动插件管理命令" });
    }
  });
}

const APPROVAL_TIMEOUT_MS = 10 * 60_000;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".harness", "target", "__pycache__"]);

export interface ServerOptions {
  session: Session;
  initialPlugins?: PluginLoadResult;
  /** Factory for additional sessions (new tab / fork / another workspace). */
  makeSession?: (
    workspaceRoot?: string,
    resume?: { sessionId: string; resumeMessages: import("../core/types.ts").Message[]; resumeUsage?: import("../core/types.ts").Usage },
  ) => Promise<Session>;
  logger: Logger;
  host?: string;
  port?: number;
  providerId: string;
  providerNote?: string;
  autoApprove?: boolean;
  maxConcurrentTurns?: number;
  /** Build a provider from saved config (hot swap from the settings UI). */
  buildProvider?: (cfg: {
    provider: string; model: string; baseUrl?: string; apiKeyEnv?: string; reasoningEffort?: string;
  }) => { provider: ModelProvider; model: string; note: string };
  initialMcp?: McpRuntime;
  reloadMcp?: (workspaceRoot: string, signal: AbortSignal) => Promise<McpRuntime>;
}

export interface RunningServer {
  url: string;
  port: number;
  close: () => Promise<void>;
}

const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "ultra", "max"]);

interface PendingApproval {
  resolve: (outcome: ApprovalOutcome) => void;
  timer: NodeJS.Timeout;
  sequence: number;
  event: { type: "permission_request"; id: string; sessionId: string; toolName: string;
    input: Record<string, unknown>; decision: PermissionDecision; origin?: "subagent" };
}

interface Hosted {
  session: Session;
  running: boolean;
  queued: boolean;
  compacting?: boolean;
  abort: AbortController | null;
  pending: Map<string, PendingApproval>;
  /** Recent file changes, so diffs survive a reload. */
  changes: { path: string; created: boolean; diff: unknown[]; at: number }[];
}

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const { logger } = opts;
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 4317;

  const clients = new Set<ServerResponse>();
  const catalog = new ModelCatalog();
  const sessions = new Map<string, Hosted>();
  const turns = new TurnQueue(opts.maxConcurrentTurns);
  let closing = false;
  let activeId = "";
  let approvalSeq = 0;
  let sessionActionPending = false;
  let deletingSessionId: string | undefined;
  let removingWorktree: string | undefined;
  /**
   * 自己的 origin / Host 白名单，listen 之后才知道真实端口。
   *
   * 以前只校验 `http://127.0.0.1|localhost`（端口任意）且 origin 缺失直接放行 ——
   * 本机任何其他端口上的页面（dev server、Jupyter、被 XSS 的本地工具）都能打到
   * /api/config 把 sandbox 改成 danger-full-access，等于远程 RCE。
   * 这里收紧成"精确到自己监听的端口"，并补上 Host 头校验（DNS rebinding）。
   */
  const selfOrigins = new Set<string>();
  const selfHosts = new Set<string>();

  const workspacePlugins = new Map<string, Promise<PluginLoadResult>>();
  if (opts.initialPlugins) workspacePlugins.set(opts.session.workspaceRoot, Promise.resolve(opts.initialPlugins));

  // A workspace owns its connections. Changing the visible tab does not end a
  // background turn, while dropping the last session must release its servers.
  type WorkspaceMcp = {
    lifetime: AbortController;
    ready: Promise<McpRuntime>;
    live?: McpRuntime;
    pending?: Set<{ name: string; abort: AbortController; done: Promise<unknown> }>;
  };
  const connections = new Map<string, WorkspaceMcp>();
  if (opts.initialMcp) connections.set(opts.session.workspaceRoot, {
    lifetime: new AbortController(), live: opts.initialMcp, ready: Promise.resolve(opts.initialMcp),
  });

  // Temporary handshakes (test connection / approve one server) also own a
  // process. Track them until it has either been published or actually closed.
  async function trackMcp<T>(entry: WorkspaceMcp, name: string, run: (signal: AbortSignal) => Promise<T>) {
    const abort = new AbortController();
    const pending = entry.pending ??= new Set();
    const task = { name, abort, done: run(abort.signal) };
    pending.add(task);
    try { return await task.done; }
    finally { pending.delete(task); }
  }

  async function releaseMcp(root: string, revoke?: string): Promise<void> {
    const old = connections.get(root);
    if (!old) return;
    if (!revoke) {
      connections.delete(root);
      old.lifetime.abort();
    }
    const pending = [...old.pending ?? []].filter(task => !revoke || task.name === revoke);
    for (const task of pending) task.abort.abort();
    const drained = Promise.allSettled(pending.map(task => task.done));
    const prefix = revoke ? "mcp__" + revoke + "__" : "mcp__";
    const live = old.live;
    // An in-progress connection was never published; a newer reload owns its UI.
    if (!live) {
      const partial = await old.ready.catch(() => undefined);
      await Promise.all([drained, ...(partial?.hosts.map(h => h.close()) ?? [])]);
      return;
    }
    const stopped = live.hosts.filter(h => !revoke || h.name === revoke).map(h => h.close());
    if (revoke) {
      live.hosts = live.hosts.filter(h => h.name !== revoke);
      live.clients = live.clients.filter(c => c.name !== revoke);
      live.tools = live.tools.filter(t => !t.name.startsWith(prefix));
      live.errors = live.errors.filter(e => e.server !== revoke);
    }
    for (const h of sessions.values()) if (h.session.workspaceRoot === root) {
      for (const [id, pending] of h.pending) {
        if (pending.event.toolName.startsWith(prefix)) resolveApproval(h, id, "deny");
      }
      if (h.session.extensionTools.length) h.session.setExtensionTools(revoke ? live.tools : []);
    }
    await Promise.all([drained, ...stopped]);
  }

  function reloadMcp(root: string) {
    const drained = releaseMcp(root);
    const lifetime = new AbortController();
    const ready = drained.then(async () => {
      lifetime.signal.throwIfAborted();
      const mcp = await opts.reloadMcp!(root, lifetime.signal);
      if (!lifetime.signal.aborted) {
        entry.live = mcp;
        for (const h of sessions.values()) {
          if (h.session.workspaceRoot === root) h.session.setExtensionTools(mcp.tools);
        }
      }
      return mcp;
    });
    const entry: WorkspaceMcp = { lifetime, ready };
    connections.set(root, entry);
    return entry;
  }

  function pluginsFor(root: string): Promise<PluginLoadResult> {
    const existing = workspacePlugins.get(root);
    if (existing) return existing;
    const loading = loadPlugins(root, logger).catch((err: unknown) => {
      if (workspacePlugins.get(root) === loading) workspacePlugins.delete(root);
      throw err;
    });
    workspacePlugins.set(root, loading);
    return loading;
  }

  // A new tab for an existing project must follow that project's live endpoint,
  // even when the session factory was created before a settings change.
  const liveModels = new Map<string, { provider: ModelProvider; model: string }>();
  async function register(session: Session): Promise<Hosted> {
    const live = liveModels.get(session.workspaceRoot);
    if (live) session.setProvider(live.provider, live.model);
    session.applyPlugins(await pluginsFor(session.workspaceRoot));
    if (closing) throw new Error("服务正在关闭。");
    const root = session.workspaceRoot;
    if (connections.has(root) || (opts.initialMcp && opts.reloadMcp)) {
      let entry = connections.get(root) ?? reloadMcp(root);
      while (true) {
        const mcp = await entry.ready.catch(err => {
          if (!entry.lifetime.signal.aborted) throw err;
        });
        if (mcp && !entry.lifetime.signal.aborted) {
          session.setExtensionTools(mcp.tools);
          break;
        }
        const next = connections.get(root);
        if (!next) throw new Error("工作区已关闭。");
        entry = next;
      }
    }
    const hosted: Hosted = { session, running: false, queued: false, abort: null, pending: new Map(), changes: [] };
    sessions.set(session.sessionId, hosted);
    session.jobs.onForegroundChange = () => {
      if (!closing && sessions.get(session.sessionId) === hosted) {
        broadcast({ type: "foreground", sessionId: session.sessionId, foreground: session.jobs.foregroundList() });
      }
    };
    session.jobs.onFinish = job => {
      if (!closing && sessions.get(session.sessionId) === hosted) {
        broadcast({ type: "job_finished", sessionId: session.sessionId, id: job.id,
          status: job.status, exitCode: job.exitCode });
      }
    };
    // Job transitions also happen between model turns. Coalesce bursts on shutdown.
    let scheduled = false;
    session.jobs.onChange = () => {
      if (closing || scheduled) return;
      scheduled = true;
      setImmediate(() => {
        scheduled = false;
        if (!closing && sessions.get(session.sessionId) === hosted) {
          broadcast({ type: "jobs", sessionId: session.sessionId, jobs: jobsFor(session) });
        }
      });
    };
    session.setApprover((req) => askApproval(hosted, req));
    if (!activeId) activeId = session.sessionId;
    return hosted;
  }

  function current(): Hosted {
    return sessions.get(activeId) ?? sessions.values().next().value!;
  }

  function writeAll(payload: string): void {
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  }

  // 流式增量按帧合并：一轮可能上万个 delta，逐个广播会把 SSE 与浏览器主线程压满
  // （表现为界面卡顿甚至无响应）。同类增量攒到下一次 tick 再发，事件语义不变。
  let pendingDelta: { type: string; sessionId: string; text: string } | null = null;
  let deltaTimer: ReturnType<typeof setTimeout> | null = null;
  function flushDelta(): void {
    if (deltaTimer) { clearTimeout(deltaTimer); deltaTimer = null; }
    const pending = pendingDelta;
    pendingDelta = null;
    if (pending) writeAll("data: " + JSON.stringify(pending) + "\n\n");
  }
  function broadcast(event: unknown): void {
    const kind = (event as { type?: string }).type;
    if (kind === "text_delta" || kind === "thinking_delta") {
      const { sessionId, text } = event as { sessionId: string; text: string };
      if (pendingDelta && (pendingDelta.type !== kind || pendingDelta.sessionId !== sessionId)) flushDelta();
      pendingDelta = { type: kind, sessionId, text: (pendingDelta?.text ?? "") + text };
      if (!deltaTimer) deltaTimer = setTimeout(flushDelta, 50);
      return;
    }
    flushDelta();
    writeAll("data: " + JSON.stringify(event) + "\n\n");
  }

  /** 还没开始过的会话用目录名区分，否则侧栏会堆一排"新会话"。 */
  function displayTitle(s: Session): string {
    const t = s.title();
    return t === "新会话" ? path.basename(s.workspaceRoot) + "（未开始）" : t;
  }

  async function storedSessions(h: Hosted) {
    return isRemoving(h) ? [] : h.session.store.list().catch(() => []);
  }

  async function buildState(h: Hosted) {
    return snapshot(h, await storedSessions(h));
  }

  function snapshot(h: Hosted, stored: Awaited<ReturnType<typeof storedSessions>>) {
    const s = h.session;
    const live = [...sessions.values()].map((x) => ({
      id: x.session.sessionId,
      title: displayTitle(x.session),
      createdAt: "",
      running: x.running,
      queued: x.queued,
    }));
    const merged = [...live];
    for (const rec of stored) {
      if (!merged.some((m) => m.id === rec.id)) {
        merged.push({ id: rec.id, title: rec.preview || "(empty)", createdAt: rec.createdAt, running: false, queued: false });
      }
    }
    return {
      sessionId: s.sessionId,
      activeSession: activeId,
      provider: s.provider.id,
      providerNote: opts.providerNote ?? "",
      model: s.model,
      mode: s.mode,
      approvalPolicy: s.approvalPolicy,
      autoApproveEdits: s.autoApproveEdits,
      permissionHistory: s.approvals.history,
      sessionGrants: s.approvals.size,
      agentMode: s.agentMode,
      sandbox: s.sandboxMode,
      // 模式只是"我想要什么"，这里给的是"实际有什么"：
      // 沙箱不可用时会退化成纯路径/命令检查，用户必须看得见。
      sandboxEnforcement: sandboxEnforcement(s.sandboxMode),
      workspace: s.workspaceRoot,
      // 还没开始过的会话用目录名区分，否则侧栏会堆一排"新会话"。
      title: displayTitle(s),
      // The UI renders the text preview. Avoid re-sending base64 with every state refresh.
      messages: s.messages.map(m => ({ ...m, content: m.content.map(b => {
        if (b.type !== "tool_result" || !b.images) return b;
        const { images, ...preview } = b;
        return preview;
      }) })),
      tools: s.tools.map((t) => ({ name: t.name, description: t.description, readOnly: t.isReadOnly })),
      stats: s.stats,
      cost: s.cost(),
      contextTokens: s.contextTokens(),
      contextWindow: s.contextWindow,
      contextTrigger: s.compaction.softLimit,
      contextUsage: s.contextUsage(),
      context: s.contextBreakdown(),
      cache: s.cost(),
      running: h.running,
      queued: h.queued,
      hooks: describeHooks(s.hooks),
      // 技能/插件的问题必须可见：静默跳过会让人以为配置生效了
      skillWarnings: s.skillWarnings,
      persistWarnings: s.persistWarnings,
      droppedTools: s.droppedTools,
      agentTypes: s.agentTypes.map((t) => ({ name: t.name, description: t.description, tools: t.tools ?? null })),
      todos: s.todos.items,
      changes: h.changes.slice(-40),
      jobs: jobsFor(s),
      foreground: s.jobs.foregroundList(),
      skills: s.skills.map((k) => ({ name: k.name, description: k.description, source: k.source, invocation: k.invocation })),
      projectSkills: s.projectSkills,
      checkpoints: s.checkpoints.depth(),
      ruleArrays: readRuleArrays(s.workspaceRoot),
      rules: [...s.rules.deny, ...s.rules.ask, ...s.rules.allow].map((r) => ({
        behavior: r.ruleBehavior,
        text: formatRule(r),
        source: r.source,
      })),
      sessions: merged,
    };
  }

  function jobsFor(s: Session) {
    return s.jobs.list().map((j) => ({
      id: j.id,
      command: redactSecrets(j.command),
      status: j.status,
      waitReason: j.waitReason,
      startedAt: j.startedAt,
      exitCode: j.exitCode,
      outputTail: redactSecrets(j.output).slice(-4000),
    }));
  }

  async function emitState(h: Hosted): Promise<void> {
    broadcast({ type: "state", sessionId: h.session.sessionId, state: await buildState(h) });
  }

  /**
   * 配置的对外形状：GET /api/config 与 POST 的 config 字段共用。
   *
   * 分开构造过一次，直接导致"设置里填了 API 却保存不了"：POST 少返回 active，
   * 前端 renderSettings 抛错并清空表单。一个构造函数，两端不会再分叉。
   */
  /**
   * 插件面板清单（同步读取，不抛错）。
   *
   * 为什么在这里做而不是缓存：面板注册发生在插件 activate 时，而 activate 可能有副作用，
   * 缓存要处理失效；面板数量很小，每次读一遍 manifest 的代价可以忽略。
   */
  function panelsOf(workspaceRoot: string): PanelDecl[] {
    try {
      return pluginPanelDirs(workspaceRoot).flatMap((p) => p.panels);
    } catch {
      return [];
    }
  }

  function configPayload(h: Hosted) {
    const cfg = describeConfig(h.session.workspaceRoot, h.session.provider.id === "unconfigured" ? undefined : {
      provider: h.session.provider.id,
      model: h.session.model,
    });
    const servers = loadSettings(h.session.workspaceRoot).settings.mcpServers ?? {};
    return {
      ...cfg,
      mcpServers: cfg.mcpServers.map(row => {
        const server = servers[row.name];
        if (!server) return row;
        const { revision, grant } = mcpIdentity(h.session.workspaceRoot, row.name, server);
        return { ...row, revision, trusted: !!grant, readOnlyHints: grant?.readOnlyHints,
          envNames: Object.keys(server.env ?? {}) };
      }),
      model: { ...cfg.model, contextWindow: h.session.contextWindow, windowOverride: h.session.windowOverride,
        trigger: h.session.compaction.softLimit, target: h.session.compaction.targetTokens },
      active: { provider: h.session.provider.id, model: h.session.model },
      workspace: h.session.workspaceRoot,
      session: h.session.sessionId,
      // 插件面板清单：UI 据此在侧栏加按钮，并动态 import() 插件自己的浏览器侧资产。
      // 这里只给"有什么"，不含任何插件代码 —— 代码走 /plugin-assets/<id>/index.js。
      panels: panelsOf(h.session.workspaceRoot),
    };
  }

  function askApproval(
    h: Hosted,
    request: {
      toolName: string;
      input: Record<string, unknown>;
      decision: PermissionDecision;
      origin?: "subagent";
    },
  ): Promise<ApprovalOutcome> {
    if (closing || h.abort?.signal.aborted || deletingSessionId === h.session.sessionId) return Promise.resolve("deny");
    if (opts.autoApprove && ordinaryPrompt(request.decision)) return Promise.resolve("allow");
    const id = "perm_" + ++approvalSeq;
    return new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => {
        resolveApproval(h, id, "deny");
      }, APPROVAL_TIMEOUT_MS);
      const event: PendingApproval["event"] = { ...request, type: "permission_request", sessionId: h.session.sessionId, id };
      h.pending.set(id, { resolve, timer, sequence: approvalSeq, event });
      broadcast(event);
    });
  }

  function resolveApproval(h: Hosted, id: string, decision: ApprovalOutcome) {
    const pending = h.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    h.pending.delete(id);
    pending.resolve(decision);
    broadcast({ type: "permission_resolved", sessionId: h.session.sessionId, id, decision });
  }

  function denyPending(h: Hosted) {
    for (const id of h.pending.keys()) resolveApproval(h, id, "deny");
  }

  function cancelTurn(h: Hosted) {
    h.abort?.abort();
    denyPending(h);
  }

  function isRemoving(h: Hosted) {
    return removingWorktree !== undefined && isInside(removingWorktree, h.session.workspaceRoot);
  }

  /** Activate (or create) the session bound to a workspace path. */
  async function switchTo(target: string) {
    const existing = [...sessions.values()].find((h) => h.session.workspaceRoot === target);
    if (existing) {
      activeId = existing.session.sessionId;
      rememberWorkspace(target);
      return buildState(existing);
    }
    const fresh = await opts.makeSession!(target);
    await fresh.init();
    const hosted = await register(fresh);
    activeId = fresh.sessionId;
    rememberWorkspace(target);
    return buildState(hosted);
  }

  async function runTurn(
    h: Hosted,
    controller: AbortController,
    ticket: TurnTicket,
    text: string,
    images?: { mediaType: string; data: string; name?: string }[],
  ): Promise<void> {
    h.running = true;
    h.queued = ticket.queued;
    h.abort = controller;
    const sessionId = h.session.sessionId;
    if (h.queued) broadcast({ type: "turn_queued", sessionId });
    let skillError: string | undefined;
    const acquired = await ticket.ready;
    h.queued = false;
    try {
      if (!acquired || controller.signal.aborted || closing) return;
      broadcast({ type: "turn_start", sessionId });
      // 旁路：子 Agent 的进度在运行中就能到前端，不必等这一轮结束。
      const live = (ev: unknown) => broadcast({ ...(ev as Record<string, unknown>), sessionId });
      for await (const ev of h.session.send(text, controller.signal, images, live)) {
        if (ev.type === "done" && ev.reason === "skill_unavailable") skillError = ev.error;
        broadcast({ ...ev, sessionId, ...(ev.type === "timing" ? { tps: h.session.cost().tps } : {}) });
        if (ev.type === "tool_end") {
          const meta = (ev.result.metadata ?? {}) as { todos?: unknown; changes?: { path: string; created: boolean; diff: unknown[] }[] };
          if (meta.todos) broadcast({ type: "todos", sessionId, todos: meta.todos });
          for (const c of meta.changes ?? []) {
            h.changes.push({ ...c, path: relativeTo(h.session.workspaceRoot, c.path), at: Date.now() });
          }
          if (h.changes.length > 80) h.changes = h.changes.slice(-80);
          if ((meta.changes ?? []).length) broadcast({ type: "changes", sessionId, changes: h.changes.slice(-40) });
          if (ev.name === "JobOutput" || ev.name === "JobList") {
            broadcast({ type: "jobs", sessionId, jobs: jobsFor(h.session) });
          }
        }
      }
    } catch (err) {
      broadcast({
        type: "notice",
        sessionId,
        level: "warn",
        code: "turn_failed",
        params: { message: err instanceof Error ? err.message : String(err) },
        text: "turn failed: " + (err instanceof Error ? err.message : String(err)),
      });
    } finally {
      if (acquired) turns.release();
      for (const id of h.pending.keys()) resolveApproval(h, id, "deny");
      // 读完磁盘后再允许此会话接单，避免上一回合的结束事件晚于下一回合的开始事件。
      const stored = await storedSessions(h);
      h.running = false;
      h.abort = null;
      broadcast({ type: "turn_end", sessionId, state: snapshot(h, stored), skillError });
    }
  }

  await register(opts.session);

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://" + host + ":" + port);
    const route = url.pathname;
    const origin = req.headers.origin;
    // 精确匹配自己的 origin：只放行本服务实际监听的端口。
    if (origin && selfOrigins.size && !selfOrigins.has(origin)) {
      res.writeHead(403).end("forbidden origin");
      return;
    }
    // Host 头也要认：没有这条，DNS rebinding 能让外部域名解析到 127.0.0.1 后
    // 用同源的 GET 读走 /api/file 里的密钥（浏览器同源 GET 不发 Origin）。
    const hostHeader = String(req.headers.host ?? "").toLowerCase();
    if (selfHosts.size && hostHeader && !selfHosts.has(hostHeader)) {
      res.writeHead(421).end("misdirected request (bad host)");
      return;
    }
    if (req.headers["sec-fetch-site"] === "cross-site") {
      res.writeHead(403).end("forbidden cross-site request");
      return;
    }

    try {
      if (route === "/api/state" && req.method === "GET") {
        const id = url.searchParams.get("session");
        const h = id ? sessions.get(id) : current();
        if (!h) return json(res, 404, { error: "no such session" });
        return json(res, 200, await buildState(h));
      }

      if (route === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.write(": connected\n\n");
        clients.add(res);
        const keepAlive = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(keepAlive);
          }
        }, 15_000);
        req.on("close", () => {
          clearInterval(keepAlive);
          clients.delete(res);
        });
        const state = await buildState(current());
        // 刷新或断线重连时同步所有待处理审批，包括非当前会话。只发给新连接。
        const pendingApprovals = [...sessions.values()].flatMap(h => [...h.pending.values()])
          .sort((a, b) => a.sequence - b.sequence).map(p => p.event);
        res.write("data: " + JSON.stringify({ type: "state", state, pendingApprovals }) + "\n\n");
        return;
      }

      if (route === "/api/message" && req.method === "POST") {
        const body = (await readJson(req)) as {
          text?: string;
          session?: string;
          images?: { mediaType?: string; data?: string; name?: string }[];
        };
        const text = String(body.text ?? "").trim();
        const images = (body.images ?? []).slice(0, 6).map((img) => ({
          mediaType: String(img.mediaType ?? "image/png"),
          data: String(img.data ?? ""),
          name: img.name ? String(img.name) : undefined,
        }));
        const ALLOWED_IMAGE = /^image\/(png|jpeg|webp|gif)$/;
        for (const img of images) {
          if (!ALLOWED_IMAGE.test(img.mediaType)) return json(res, 400, { error: "unsupported image type " + img.mediaType });
          if (!img.data || img.data.length > 8_000_000) return json(res, 400, { error: "image payload missing or too large" });
        }
        if (!text && !images.length) return json(res, 400, { error: "empty message" });
        const h = body.session ? sessions.get(body.session) : current();
        if (!h) return json(res, 404, { error: "no such session" });
        if (closing) return json(res, 503, { error: "服务正在关闭" });
        if (deletingSessionId === h.session.sessionId || isRemoving(h)) return json(res, 409, { error: "会话或工作树正在删除" });
        if (h.running || h.compacting) return json(res, 409, { error: "会话正在运行或压缩" });
        const controller = new AbortController();
        const bytes = images.reduce((n, img) => n + Buffer.byteLength(img.data) + Buffer.byteLength(img.name ?? ""), Buffer.byteLength(text));
        const ticket = turns.reserve(controller.signal, bytes);
        if (!ticket) return json(res, 429, { error: "任务队列已满，请稍后重试" });
        void runTurn(h, controller, ticket, text, images).catch(err => logger.error(String(err)));
        json(res, 202, { ok: true, queued: ticket.queued });
        return;
      }

      if (route === "/api/sessions" && req.method === "GET") {
        return json(res, 200, (await buildState(current())).sessions);
      }

      if (route === "/api/sessions" && req.method === "POST") {
        const body = (await readJson(req)) as { action?: string; id?: string };
        const action = body.action ?? "";
        if (sessionActionPending) return json(res, 409, { error: "另一个会话操作正在进行" });
        sessionActionPending = true;
        try {
          if (action === "activate" && body.id) {
            const h = sessions.get(body.id);
            if (h) {
              activeId = body.id;
              return json(res, 200, await buildState(h));
            }
            // 只在磁盘上的历史会话：现场恢复并注册（早先直接 404，列表点不动）。
            if (!opts.makeSession) return json(res, 404, { error: "not loaded; restart with --resume " + body.id });
            const loaded = await current().session.store.load(body.id);
            if (!loaded.meta) return json(res, 404, { error: "no such session: " + body.id });
            const fresh = await opts.makeSession(loaded.meta.workspaceRoot, {
              sessionId: body.id,
              resumeMessages: loaded.messages,
              resumeUsage: loaded.usage,
            });
            await fresh.init();
            const hosted = await register(fresh);
            activeId = body.id;
            return json(res, 200, await buildState(hosted));
          }
          if (action === "new" || action === "fork") {
            if (!opts.makeSession) return json(res, 400, { error: "session factory not configured" });
            if (sessions.size >= 50) return json(res, 400, { error: "活动会话过多（上限 50），请先删除一些" });
            const source = current().session;
            const fresh = await opts.makeSession(source.workspaceRoot);
            await fresh.init();
            if (action === "fork") {
              // 继承来的历史必须一起落盘：只赋 fresh.messages 的话，重启后 fork
              // 会话只剩 fork 之后的两条消息，上下文全丢。
              await fresh.replaceMessages(JSON.parse(JSON.stringify(source.messages)));
            }
            await register(fresh);
            activeId = fresh.sessionId;
            return json(res, 200, await buildState(sessions.get(fresh.sessionId)!));
          }
          if (action === "delete" && body.id) {
            deletingSessionId = body.id;
            const live = sessions.get(body.id);
            if (live?.compacting) return json(res, 409, { error: "会话正在压缩，请稍后重试" });
            const store = live?.session.store ?? current().session.store;
            const onDisk = await store.ids();
            const all = new Set([...sessions.keys(), ...onDisk]);
            const needsReplacement = live && sessions.size === 1;
            if ((all.size <= 1 && all.has(body.id)) || (needsReplacement && !opts.makeSession)) {
              return json(res, 400, { error: "不能删除最后一个会话" });
            }
            if (live) {
              cancelTurn(live);
              for (const deadline = Date.now() + 5000; live.running && Date.now() < deadline; ) {
                await new Promise((resolve) => setTimeout(resolve, 10));
              }
              if (live.running) return json(res, 409, { error: "会话仍在停止，请稍后重试" });
              await live.session.jobs.killAll();
              await live.session.flushPersist();
              if (sessions.size === 1 && opts.makeSession) {
                const fresh = await opts.makeSession(undefined);
                await fresh.init();
                await register(fresh);
              }
            }
            const removed = await store.remove(body.id);
            if (!live && !removed) return json(res, 404, { error: "会话不存在" });
            if (live) {
              sessions.delete(body.id);
              const root = live.session.workspaceRoot;
              if (![...sessions.values()].some(h => h.session.workspaceRoot === root)) await releaseMcp(root);
            }
            if (!sessions.has(activeId)) activeId = current().session.sessionId;
            return json(res, 200, await buildState(current()));
          }
          return json(res, 400, { error: "unknown action" });
        } finally {
          deletingSessionId = undefined;
          sessionActionPending = false;
        }
      }

      if (route === "/api/permission" && req.method === "POST") {
        const body = (await readJson(req)) as { id?: string; decision?: ApprovalOutcome };
        for (const h of sessions.values()) {
          const p = body.id ? h.pending.get(body.id) : undefined;
          if (!p || !body.id) continue;
          const decision: ApprovalOutcome =
            body.decision === "allow" || body.decision === "task" || body.decision === "always" ? body.decision : "deny";
          resolveApproval(h, body.id, decision);
          return json(res, 200, { ok: true });
        }
        return json(res, 404, { error: "no such approval" });
      }

      if (route === "/api/cancel" && req.method === "POST") {
        const body = (await readJson(req)) as { session?: string };
        const h = body.session ? sessions.get(body.session) : current();
        if (h) cancelTurn(h);
        return json(res, 200, { ok: true });
      }

      if (route === "/api/settings" && req.method === "POST") {
        const body = (await readJson(req)) as {
          mode?: string;
          approvalPolicy?: "ask" | "never";
          autoApproveEdits?: boolean;
          revoke?: boolean;
          sandbox?: string;
          agentMode?: string;
          session?: string;
        };
        const h = body.session ? sessions.get(body.session) : current();
        if (!h) return json(res, 404, { error: "no such session" });
        // 枚举白名单：模式是安全边界，"随便传个字符串"不该被当成合法的权限模式。
        if (body.mode !== undefined && !isPermissionMode(body.mode)) return json(res, 400, { error: "unknown permission mode: " + body.mode });
        if (body.sandbox !== undefined && !isSandboxMode(body.sandbox)) return json(res, 400, { error: "unknown sandbox mode: " + body.sandbox });
        if (body.approvalPolicy !== undefined && !isApprovalPolicy(body.approvalPolicy)) return json(res, 400, { error: "invalid approval policy" });
        if (body.autoApproveEdits !== undefined && typeof body.autoApproveEdits !== "boolean") return json(res, 400, { error: "invalid autoApproveEdits" });
        const locked = h.session.managedConflict({ permissionMode: body.mode, sandboxMode: body.sandbox,
          approvalPolicy: body.approvalPolicy, autoApproveEdits: body.autoApproveEdits });
        if (locked) return json(res, 403, { error: "管理员已固定此设置：" + locked });
        const previous = h.session.approvals.revision;
        h.session.applyBehavior({ permissionMode: body.mode, sandboxMode: body.sandbox,
          approvalPolicy: body.approvalPolicy, autoApproveEdits: body.autoApproveEdits });
        if (body.revoke === true) h.session.approvals.revoke();
        if (previous !== h.session.approvals.revision) denyPending(h);
        if (body.agentMode === "default" || body.agentMode === "makePlugin") {
          h.session.setAgentMode(body.agentMode);
        }
        await emitState(h);
        return json(res, 200, { ok: true });
      }

      if (route === "/api/skills" && req.method === "POST") {
        const { session, action, revisions, content } = await readJson(req) as {
          session: string; action: "preview" | "editor" | "trust" | "revoke" | "create" | "edit" | "remove"; revisions: string[]; content?: string;
        };
        const h = sessions.get(session);
        if (!h) return json(res, 404, { error: "请重新打开会话。" });
        const root = h.session.workspaceRoot;
        let backup;
        try {
          if (action === "preview" || action === "editor") {
            const content = previewProjectSkill(root, h.session.projectSkills, revisions?.[0], action === "editor");
            return json(res, 200, { content });
          }
          if (action === "create" || action === "edit" || action === "remove") {
            backup = changeProjectFile(root, h.session.projectSkills, action, revisions?.[0], content);
          } else reviewProjectSkills(root, revisions, action);
        } catch (err) {
          return json(res, 409, { error: err instanceof Error ? err.message : "技能审核失败。" });
        }
        for (const other of sessions.values()) if (other.session.workspaceRoot === root) {
          if (["revoke", "edit", "remove"].includes(action) && other.running) cancelTurn(other);
          other.session.refreshSkills();
          await emitState(other);
        }
        return json(res, 200, { ok: true, backup });
      }

      if (route === "/api/command" && req.method === "POST") {
        const body = (await readJson(req)) as { command?: string; session?: string };
        const h = body.session ? sessions.get(body.session) : current();
        if (!h) return json(res, 404, { error: "no such session" });
        const cmd = (body.command ?? "").trim();
        // /compact 可以带关注点：只切第一段当命令，剩下的原样传给摘要器。
        const [name, ...args] = cmd.split(/\s+/);
        if (isRemoving(h) || deletingSessionId === h.session.sessionId) return json(res, 409, { error: "会话或工作树正在删除" });
        if (["compact", "clear", "undo"].includes(name) && (h.running || h.compacting)) {
          return json(res, 409, { error: "会话正在排队、运行或压缩" });
        }
        if (name === "compact") {
          h.compacting = true;
          const r = await h.session.compactNow(args.join(" ").trim() || undefined).finally(() => {
            h.compacting = false;
          });
          if (r.warning) broadcast({ type: "notice", sessionId: h.session.sessionId, level: "warn", text: r.warning });
          else broadcast({
            type: "compaction",
            sessionId: h.session.sessionId,
            applied: r.applied,
            tokensBefore: r.before,
            tokensAfter: r.after,
          });
        } else if (name === "clear") {
          h.session.clear();
          h.changes = [];
        } else if (name === "undo") {
          const undone = h.session.undoLast();
          broadcast({
            type: "notice",
            sessionId: h.session.sessionId,
            level: undone && !undone.skipped?.length ? "info" : "warn",
            code: undone ? "undo_done" : "undo_none",
            params: undone ? { id: undone.id, count: undone.restored.length, skipped: undone.skipped?.length ?? 0 } : {},
            text: undone
              ? "undid " + undone.id + ": restored " + undone.restored.length + " file(s)" + (undone.skipped?.length ? "; " + undone.skipped.length + " file(s) remain for retry" : "")
              : "nothing to undo",
          });
        } else if (name === "skills") {
          h.session.refreshSkills();
        } else if (name === "jobs") {
          return json(res, 200, jobsFor(h.session));
        } else {
          // 插件命令：和 REPL 共用同一套查找（不用记哪些是内置、哪些是插件）。
          // 用 plugins/commands.ts 而不是 import("../cli/main.ts")：避免服务端反向依赖 CLI。
          const root = h.session.workspaceRoot;
          const hit = await findPluginCommand(root, name, args.join(" "), (await pluginsFor(root)).runtimes);
          if (!hit) return json(res, 400, { error: "unknown command" });
          broadcast({
            type: "notice",
            sessionId: h.session.sessionId,
            level: "info",
            code: "plugin_command",
            params: { name, plugin: hit.plugin },
            text: hit.output,
          });
          return json(res, 200, { ok: true, output: hit.output });
        }
        await emitState(h);
        return json(res, 200, { ok: true });
      }

      if (route === "/api/config" && req.method === "GET") {
        const id = url.searchParams.get("session");
        const h = id === null ? current() : sessions.get(id);
        if (!h) return json(res, 404, { error: "会话已关闭，请重新打开设置。" });
        return json(res, 200, configPayload(h));
      }

      if (route === "/api/config/models" && req.method === "POST") {
        const body = (await readJson(req)) as ConfigPatch & { session?: string; refresh?: boolean };
        const h = body?.session === undefined ? current() : sessions.get(body.session);
        if (!h) return json(res, 404, { error: "会话已关闭，请重新打开设置。" });
        if (!body || typeof body !== "object" || (body.baseUrl !== undefined && typeof body.baseUrl !== "string") ||
          (body.apiKey !== undefined && typeof body.apiKey !== "string")) return json(res, 400, { error: "模型查询参数无效。" });
        const config = readAppConfig({ workspaceRoot: h.session.workspaceRoot });
        const provider = body.provider ?? config.model.provider;
        const base = body.baseUrl ?? (provider === config.model.provider ? config.model.baseUrl : "") ?? "";
        res.setHeader("cache-control", "no-store");
        try {
          const endpoint = modelsEndpoint(provider, base);
          const key = body.apiKey?.trim() || discoveryKey(provider as ProviderName, base);
          if (!key) return json(res, 400, { error: "此地址没有可直接使用的密钥。请填写对应的 API Key，再获取模型。" });
          return json(res, 200, await catalog.list(provider, endpoint, key, body.refresh === true));
        } catch (err) {
          return json(res, 400, { error: err instanceof CatalogError ? err.message : "无法获取模型清单。" });
        }
      }

      if (route === "/api/config" && req.method === "POST") {
        const body = (await readJson(req)) as ConfigPatch & { session?: string };
        const h0 = body.session === undefined ? current() : sessions.get(body.session);
        if (!h0) return json(res, 404, { error: "会话已关闭，请重新打开设置。" });
        if (closing || isRemoving(h0)) return json(res, 409, { error: "工作区正在关闭。" });
        if (body.mcpTrust) {
          const root = h0.session.workspaceRoot;
          const server = loadSettings(root).settings.mcpServers?.[body.mcpTrust.name];
          if (!server || !opts.reloadMcp) return json(res, 400, { error: "MCP 服务不存在或不支持重连。" });
          try {
            changeMcpTrust(root, server, body.mcpTrust);
            const { name, allow } = body.mcpTrust;
            let mcpErrors: string[] = [];
            const currentMcp = connections.get(root);
            if (currentMcp?.live) {
              const live = currentMcp.live;
              const stopped = releaseMcp(root, name);
              if (!allow) await stopped;
              else {
                const added = await trackMcp(currentMcp, name, async signal => {
                  await stopped;
                  if (signal.aborted) return;
                  const one = await connectMcpServers({ mcpServers: { [name]: server } }, logger, root, signal);
                  if (signal.aborted) {
                    await Promise.all(one.hosts.map(host => host.close()));
                    return;
                  }
                  live.hosts.push(...one.hosts);
                  live.clients.push(...one.clients);
                  live.tools = live.tools.concat(one.tools);
                  live.errors.push(...one.errors);
                  for (const h of sessions.values()) if (h.session.workspaceRoot === root) h.session.setExtensionTools(live.tools);
                  return one;
                });
                if (!added) return json(res, 409, { error: "MCP 配置已再次更新，请刷新。" });
                mcpErrors = added.errors.map(e => redactSecrets(e.message));
              }
            } else {
              const entry = reloadMcp(root);
              const mcp = await entry.ready;
              if (entry.lifetime.signal.aborted) return json(res, 409, { error: "MCP 配置已再次更新，请刷新。" });
              if (allow) mcpErrors = mcp.errors.filter(e => e.server === name).map(e => redactSecrets(e.message));
            }
            for (const h of sessions.values()) if (h.session.workspaceRoot === root) await emitState(h);
            return json(res, 200, { ok: true, config: configPayload(h0), mcpErrors });
          } catch (err) {
            return json(res, 400, { error: err instanceof Error ? err.message : "无法更新 MCP 授权。" });
          }
        }
        const locked = h0.session.managedConflict(body);
        if (locked) return json(res, 403, { error: "管理员已固定此设置：" + locked });
        if (body.provider === "compatible" && !body.baseUrl) {
          return json(res, 400, { error: "自定义兼容端点需要填写 Base URL" });
        }
        const budgetError = validateBudgetSettings(body);
        if (budgetError) return json(res, 400, { error: budgetError });
        if (body.maxTurns !== undefined && (body.maxTurns < 1 || body.maxTurns > 500)) {
          return json(res, 400, { error: "最大轮次需要在 1 到 500 之间" });
        }
        if (body.temperature !== undefined && (body.temperature < 0 || body.temperature > 2)) {
          return json(res, 400, { error: "temperature 需要在 0 到 2 之间" });
        }
        if (body.approvalPolicy !== undefined && !isApprovalPolicy(body.approvalPolicy)) return json(res, 400, { error: "invalid approval policy" });
        if (body.autoApproveEdits !== undefined && typeof body.autoApproveEdits !== "boolean") return json(res, 400, { error: "invalid autoApproveEdits" });
        if (body.permissionMode !== undefined && !isPermissionMode(body.permissionMode)) {
          return json(res, 400, { error: "unknown permission mode: " + body.permissionMode });
        }
        if (body.sandboxMode !== undefined && !isSandboxMode(body.sandboxMode)) {
          return json(res, 400, { error: "unknown sandbox mode: " + body.sandboxMode });
        }
        // 空串 = "用端点默认"，是合法输入；其余必须是已知档位。
        const effortInput = body.reasoningEffort as string | undefined;
        if (effortInput && !REASONING_EFFORTS.has(effortInput)) return json(res, 400, { error: "unknown reasoning effort: " + effortInput });

        // Fail before writing anything: a saved config with no usable key would
        // brick the next start.
        const targetProvider = body.provider ?? h0.session.provider.id;
        const mcpOnly = body.mcpServers && Object.keys(body).every(k => ["session", "mcpServers", "scope"].includes(k));
        if (targetProvider !== "mock" && !mcpOnly) {
          if (body.baseUrl !== undefined && !body.apiKey?.trim() &&
              !discoveryKey(targetProvider as ProviderName, body.baseUrl)) {
            return json(res, 400, { error: "此地址没有匹配的密钥，请填写对应的 API Key。" });
          }
          const existing = resolveApiKey(targetProvider, body.apiKeyEnv);
          const willHaveKey = Boolean(body.apiKey && body.apiKey.trim()) || Boolean(existing.key);
          if (!willHaveKey) {
            return json(res, 400, { error: "缺少 API Key：请先填写密钥再保存" });
          }
        }
        let savedConfig;
        try {
          savedConfig = saveAppConfig(h0.session.workspaceRoot, body, {
            provider: h0.session.provider.id, model: h0.session.model,
          });
        } catch (err) {
          if (!body.mcpServers) throw err;
          return json(res, 400, { error: redactSecrets(err instanceof Error ? err.message : "保存 MCP 配置失败") });
        }
        const swap = !!(body.provider || body.model || body.baseUrl !== undefined ||
          body.reasoningEffort !== undefined || body.apiKey !== undefined);
        let swapError: string | null = null;
        const configs = new Map([[h0.session.workspaceRoot, savedConfig]]);
        for (const h of sessions.values()) {
          const root = h.session.workspaceRoot;
          if (root !== h0.session.workspaceRoot && body.scope !== "user") continue;
          const config = configs.get(root) ?? readAppConfig({ workspaceRoot: root });
          configs.set(root, config);
          const { behavior } = config;
          const previous = h.session.approvals.revision;
          h.session.applyBehavior({
            approvalPolicy: body.approvalPolicy === undefined ? undefined : behavior.approvalPolicy,
            autoApproveEdits: body.autoApproveEdits === undefined ? undefined : behavior.autoApproveEdits,
            permissionMode: body.permissionMode === undefined ? undefined : behavior.permissionMode,
            sandboxMode: body.sandboxMode === undefined ? undefined : behavior.sandboxMode,
            maxTurns: body.maxTurns === undefined ? undefined : behavior.maxTurns,
            maxDelegations: body.maxDelegations === undefined ? undefined : behavior.maxDelegations,
            taskTokenBudget: body.taskTokenBudget === undefined ? undefined : behavior.taskTokenBudget,
            maxTokens: body.maxTokens === undefined ? undefined : behavior.maxTokens,
            temperature: body.temperature === undefined ? undefined : behavior.temperature,
            fallbackModel: body.fallbackModel === undefined ? undefined : behavior.fallbackModel,
          });
          if (previous !== h.session.approvals.revision) denyPending(h);
          if (opts.buildProvider && swap) {
            try {
              const built = opts.buildProvider({
                provider: body.provider ? config.model.provider : h.session.provider.id,
                model: body.model !== undefined ? config.model.model : h.session.model,
                baseUrl: config.model.baseUrl,
                apiKeyEnv: config.model.apiKeyEnv,
                reasoningEffort: behavior.reasoningEffort ?? "",
              });
              liveModels.set(root, { provider: built.provider, model: built.model });
              h.session.setProvider(built.provider, built.model);
              if (h === h0) {
                opts.providerId = built.provider.id;
                opts.providerNote = built.note;
              }
            } catch (err) {
              swapError = err instanceof Error ? err.message : String(err);
              continue;
            }
          }
          if (swap || body.contextWindow !== undefined) {
            const limits = swap && opts.buildProvider && body.provider ? config.model : readAppConfig({
              workspaceRoot: root, overrides: { provider: h.session.provider.id, model: h.session.model },
            }).model;
            h.session.setContextWindow(limits.windowOverride);
          }
        }

        const mcpErrors: string[] = [];
        if (opts.reloadMcp && body.mcpServers) {
          // Also invalidate a workspace still opening its first session.
          if (body.scope === "user") for (const root of connections.keys()) {
            if (!configs.has(root)) configs.set(root, readAppConfig({ workspaceRoot: root }));
          }
          await Promise.all([...configs].map(async ([root, config]) => {
            if (body.scope === "user" && config.mcpScope !== "user") return;
            if (removingWorktree && isInside(removingWorktree, root)) return;
            const entry = reloadMcp(root);
            try {
              const mcp = await entry.ready;
              if (entry.lifetime.signal.aborted) return;
              const servers = loadSettings(root).settings.mcpServers ?? {};
              for (const e of mcp.errors) {
                const server = servers[e.server];
                if (server && !mcpIdentity(root, e.server, server).grant) continue;
                const where = root === h0.session.workspaceRoot ? "" : root + " · ";
                mcpErrors.push(where + e.server + " — " + redactSecrets(e.message));
              }
            } catch (err) {
              if (!entry.lifetime.signal.aborted) mcpErrors.push(redactSecrets(err instanceof Error ? err.message : String(err)));
            }
          }));
        }

        for (const h of sessions.values()) await emitState(h);
        // POST 也要返回**和 GET 完全一样**的形状：前端保存后会拿它直接重渲染，
        // 少了 active/workspace 就会在 renderSettings 里抛错，把表单炸成空白。
        const cfg = configPayload(h0);
        if (swapError) return json(res, 400, { error: swapError, config: cfg });
        return json(res, 200, { ok: true, config: cfg, mcpErrors });
      }

      if (route === "/api/mcp/test" && req.method === "POST") {
        const { session, name, revision } = await readJson(req) as { session: string; name: string; revision: string };
        const hosted = sessions.get(session);
        if (closing || !hosted || isRemoving(hosted)) return json(res, 409, { error: "工作区正在关闭。" });
        const root = hosted.session.workspaceRoot;
        const entry = connections.get(root);
        const cfg = root && loadSettings(root).settings.mcpServers?.[name];
        if (!root || !cfg || mcpIdentity(root, name, cfg).revision !== revision)
          return json(res, 409, { error: "服务已变化，请重新打开设置。" });
        const start = Date.now();
        try {
          const approval = approvedMcp(root, name, cfg);
          const probe = async (signal?: AbortSignal) => {
            const client = await McpClient.connect(name, approval.resolved, logger, signal);
            try {
              signal?.throwIfAborted();
              approval.verify(client.tools);
              return { count: client.tools.length, ms: Date.now() - start };
            } finally { await client.close(); }
          };
          return json(res, 200, await (entry ? trackMcp(entry, name, probe) : probe()));
        } catch (err) {
          return json(res, 400, { error: redactSecrets(err instanceof Error ? err.message : "连接失败").slice(0, 300) });
        }
      }

      if (route === "/api/config/test" && req.method === "POST") {
        if (!opts.buildProvider) return json(res, 400, { error: "当前进程不支持测试连接" });
        const body = (await readJson(req)) as ConfigPatch;
        const sessionId = (body as { session?: string }).session;
        const h = sessionId === undefined ? current() : sessions.get(sessionId);
        if (!h) return json(res, 404, { error: "会话已关闭，请重新打开设置。" });
        const target = body.provider ?? h.session.provider.id;
        if (target !== "mock" && body.baseUrl !== undefined && !discoveryKey(target as ProviderName, body.baseUrl)) {
          return json(res, 400, { error: "请先为此地址配置对应的 API Key。" });
        }
        let built;
        try {
          built = opts.buildProvider({
            provider: body.provider ?? h.session.provider.id,
            model: body.model ?? h.session.model,
            baseUrl: body.baseUrl,
            apiKeyEnv: body.apiKeyEnv,
          });
        } catch (err) {
          return json(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20_000);
        const started = Date.now();
        let sample = "";
        try {
          for await (const ev of built.provider.stream({
            model: built.model,
            system: "Reply with the single word: pong",
            messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
            tools: [],
            maxTokens: 16,
            signal: controller.signal,
          })) {
            if (ev.type === "text_delta") sample += ev.text;
          }
          clearTimeout(timer);
          return json(res, 200, {
            ok: true,
            ms: Date.now() - started,
            model: built.model,
            sample: sample.slice(0, 60) || "(空响应)",
          });
        } catch (err) {
          clearTimeout(timer);
          return json(res, 200, {
            ok: false,
            ms: Date.now() - started,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // ---- 插件能力面：/plugin/<id>/<path> 与 /plugin-assets/<id>/<file> ----
      // 放在 /api/* 之前：这两类是"插件拥有的路由"，不参与内核路由表。
      const pluginRoute = parsePluginRoute(route);
      if (pluginRoute) {
        const workspaceRoot = current().session.workspaceRoot;
        const loadedPlugins = await pluginsFor(workspaceRoot);
        const runtime = loadedPlugins.runtimes.find((r) => r.pluginId === pluginRoute.id);
        if (!runtime) return json(res, 404, { error: "plugin not found: " + pluginRoute.id });
        const hit = runtime.routes.find((r) => r.method === req.method && r.path === pluginRoute.rest);
        if (!hit) return json(res, 404, { error: "no route " + req.method + " /" + pluginRoute.rest + " in plugin " + pluginRoute.id });
        try {
          let body: unknown;
          if (req.method === "POST") {
            try { body = await readJson(req); }
            catch { return json(res, 400, { error: "invalid request body" }); }
          }
          const query: Record<string, string> = {};
          url.searchParams.forEach((v, k) => (query[k] = v));
          const out = await hit.handler({
            pluginId: runtime.pluginId,
            method: req.method ?? "GET",
            path: pluginRoute.rest,
            query,
            body,
            workspaceRoot,
          });
          if (out?.text !== undefined) return text(res, out.status ?? 200, out.text);
          return json(res, out?.status ?? 200, out?.json ?? {});
        } catch (err) {
          return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      }

      const assetReq = parsePluginAsset(route);
      if (assetReq) {
        const loadedPlugins = await pluginsFor(current().session.workspaceRoot);
        const runtime = loadedPlugins.runtimes.find((r) => r.pluginId === assetReq.id);
        const abs = resolveAssetPath(runtime, assetReq.file);
        // 目录穿越、插件不存在、文件不存在都走同一个 404：不泄露"哪个路径存在"
        if (!abs) return json(res, 404, { error: "asset not found" });
        return pipeAsset(abs, res);
      }

      if (route === "/api/plugins" && req.method === "GET") {
        const id = url.searchParams.get("session");
        const ws = (id ? sessions.get(id) : current())?.session.workspaceRoot;
        if (!ws) return json(res, 404, { error: "会话已关闭。" });
        const infos = inspectPlugins(ws);
        const loaded = await pluginsFor(ws);
        const byDir = new Map(loaded.plugins.map((p) => [p.dir, p]));
        const runtimes = new Map(loaded.runtimes.map(rt => [rt.pluginDir, rt]));
        return json(res, 200, {
          workspace: ws,
          plugins: infos.map((info) => {
            const hit = byDir.get(info.dir);
            const runtime = runtimes.get(info.dir);
            return {
              ...info,
              commands: runtime?.commands.map(cmd => "/" + cmd.name.replace(/^\//, "")) ?? [],
              panels: runtime?.panels.length ?? 0,
              tools: hit?.tools ?? 0,
              skills: hit?.skills ?? 0,
              hooks: hit?.hooks ?? 0,
            };
          }),
          errors: loaded.errors,
        });
      }

      if (route === "/api/plugins" && req.method === "POST") {
        const body = (await readJson(req)) as { session?: string; action?: string; dir?: string; enabled?: boolean; name?: string; source?: string };
        const ws = (body.session === undefined ? current() : sessions.get(body.session))?.session.workspaceRoot;
        if (!ws || (!body.session && ["install", "uninstall"].includes(body.action ?? "")))
          return json(res, 404, { error: "请重新打开设置。" });
        let backup;
        const target = typeof body.dir === "string" ? inspectPlugins(ws).find((p) => p.dir === body.dir) : undefined;
        if (["setEnabled", "open", "uninstall"].includes(body.action ?? "") && !target) {
          return json(res, 400, { error: "unknown plugin directory" });
        }

        if (target && body.action !== "open") {
          const safe = pluginDestination(ws, path.basename(target.dir), target.source);
          const file = path.join(safe, "plugin.json");
          if (path.relative(safe, realResolve(target.dir)) || path.relative(file, realResolve(file)) || lstatSync(file).nlink !== 1)
            return json(res, 400, { error: "无法管理链接目录或清单。" });
        }
        if (body.action === "install") {
          let src = typeof body.source === "string" ? body.source.trim() : "";
          if (/^https:\/\/github\.com\/[a-z\d-]+\/[\w.-]+\/?$/i.test(src)) src = src.replace(/\/$/, "").replace(/(?:\.git)?$/, ".git");
          else if (!path.isAbsolute(src) || /^[\\/]{2}/.test(src) || !lstatSync(src, { throwIfNoEntry: false })?.isDirectory())
            return json(res, 400, { error: "请输入本地插件目录的绝对路径或 GitHub HTTPS 仓库地址。" });
          const result = await runCli(["plugin", "install", src, "--workspace", ws, "--disabled"]);
          if (result.code) return json(res, 400, { error: result.error || "插件安装失败。" });
        } else if (body.action === "uninstall" && target) {
          if (body.name !== target.name) return json(res, 409, { error: "插件已变化，请刷新。" });
          shutdownHost(target.dir);
          const archive = mkdtempSync(path.join(path.dirname(target.dir), ".removed-"));
          backup = path.join(archive, path.basename(target.dir));
          renameSync(target.dir, backup);
        } else if (body.action === "setEnabled" && target) {
          setPluginEnabled(target.dir, body.enabled !== false);
          shutdownHost(target.dir);
        } else if (body.action === "open" && body.dir) {
          try {
            if (process.platform === "win32") spawn("explorer.exe", [body.dir], { detached: true }).unref();
            else if (process.platform === "darwin") spawn("open", [body.dir], { detached: true }).unref();
            else spawn("xdg-open", [body.dir], { detached: true }).unref();
          } catch {
            return json(res, 400, { error: "无法打开文件管理器" });
          }
          return json(res, 200, { ok: true });
        } else if (body.action === "scaffold" && body.name) {
          const name = String(body.name).trim();
          if (!/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(name)) {
            return json(res, 400, { error: "插件名只能包含字母、数字、点、下划线、连字符" });
          }
          pluginDestination(ws, name);
          const result = await runCli(["plugin", "new", name, "--workspace", ws]);
          if (result.code) return json(res, 400, { error: result.error || "脚手架创建失败" });
        } else if (body.action !== "reload" && body.action !== "setEnabled") {
          return json(res, 400, { error: "unknown action" });
        }

        const roots = target?.source === "user" ? [...workspacePlugins.keys()] : [ws];
        for (const root of roots) {
          if (body.action === "reload") shutdownHosts(root);
          workspacePlugins.delete(root);
        }
        await Promise.all(roots.map(async (root) => {
          const pending = pluginsFor(root);
          const loaded = await pending;
          if (workspacePlugins.get(root) !== pending) return;
          const affected = [...sessions.values()].filter((h) => h.session.workspaceRoot === root);
          for (const h of affected) h.session.applyPlugins(loaded);
          await Promise.all(affected.map(emitState));
        }));
        const loaded = await pluginsFor(ws);
        return json(res, 200, {
          ok: true,
          backup, panels: panelsOf(ws),
          loaded: loaded.plugins.length,
          tools: loaded.tools.length,
          errors: loaded.errors,
        });
      }

      if (route === "/api/rules" && req.method === "GET") {
        return json(res, 200, readRuleArrays(current().session.workspaceRoot));
      }

      if (route === "/api/rules" && req.method === "POST") {
        const body = (await readJson(req)) as Partial<RuleArrays> & { session?: string };
        const owner = body.session === undefined ? current() : sessions.get(body.session);
        if (!owner) return json(res, 404, { error: "会话已关闭，请重新打开规则面板。" });
        const workspace = owner.session.workspaceRoot;
        const incoming: RuleArrays = {
          allow: body.allow ?? [],
          deny: body.deny ?? [],
          ask: body.ask ?? [],
        };
        for (const [behavior, list] of Object.entries(incoming) as [string, string[]][]) {
          if (!Array.isArray(list) || list.some(rule => typeof rule !== "string")) return json(res, 400, { error: "规则应为文本列表" });
          for (const rule of list) {
            const problem = isValidRule(rule);
            if (problem) return json(res, 400, { error: behavior + ": " + problem });
          }
        }
        const saved = writeRuleArrays(workspace, incoming);
        const reloaded = loadSettings(workspace);
        const affected = [...sessions.values()].filter((h) => h.session.workspaceRoot === workspace);
        for (const h of affected) {
          h.session.approvals.revoke();
          denyPending(h);
          for (const kind of ["allow", "ask", "deny"] as const) {
            h.session.rules[kind] = [
              ...h.session.rules[kind].filter((r) => r.source !== "project"),
              ...reloaded.rules[kind].filter((r) => r.source === "project"),
            ];
          }
        }
        await Promise.all(affected.map(emitState));
        return json(res, 200, saved);
      }

      if (route === "/api/workspaces" && req.method === "GET") {
        return json(res, 200, {
          current: current().session.workspaceRoot,
          recent: listRecentEntries(),
          favorites: listFavoriteEntries(),
        });
      }

      if (route === "/api/workspaces/favorite" && req.method === "POST") {
        const body = (await readJson(req)) as { path?: string; favorite?: boolean };
        const check = validateWorkspace(String(body.path ?? ""));
        if (!check.ok) return json(res, 400, { error: check.error || "无效路径" });
        const favorite = setFavorite(check.path, body.favorite !== false);
        return json(res, 200, {
          ok: true,
          favorite,
          recent: listRecentEntries(),
          favorites: listFavoriteEntries(),
        });
      }

      if (route === "/api/workspace" && req.method === "POST") {
        if (!opts.makeSession) return json(res, 400, { error: "当前进程不支持切换工作区" });
        const body = (await readJson(req)) as { path?: string };
        const check = validateWorkspace(String(body.path ?? ""));
        if (!check.ok) return json(res, 400, { error: check.error || "无效路径" });

        if (sessionActionPending) return json(res, 409, { error: "另一个会话或工作区操作正在进行" });
        sessionActionPending = true;
        try {
          return json(res, 200, await switchTo(realResolve(check.path)));
        } finally {
          sessionActionPending = false;
        }
      }

      if (route === "/api/worktrees" && req.method === "GET") {
        const workspace = current().session.workspaceRoot;
        const repo = await mainRepositoryRoot(workspace);
        if (!repo) return json(res, 200, { repo: null, workspace, worktrees: [] });
        const wt = await listWorktrees(repo);
        return json(res, 200, {
          repo,
          workspace,
          worktrees: wt.map((w) => ({
            ...w,
            sessions: [...sessions.values()].filter((h) => h.session.workspaceRoot === w.path).length,
          })),
        });
      }

      if (route === "/api/worktrees" && req.method === "POST") {
        if (!opts.makeSession) return json(res, 400, { error: "当前进程不支持切换工作区" });
        const body = (await readJson(req)) as {
          action?: string;
          name?: string;
          requirements?: string[];
          base?: string;
          path?: string;
          force?: boolean;
        };
        if (sessionActionPending) return json(res, 409, { error: "另一个会话或工作区操作正在进行" });
        sessionActionPending = true;
        try {
          const repo = await mainRepositoryRoot(current().session.workspaceRoot);
          if (!repo) return json(res, 400, { error: "当前工作区不是 git 仓库" });
          if (body.action === "create") {
            const created = await createWorktree(repo, String(body.name ?? ""), body.base, body.requirements);
            if (!created.ok) return json(res, 400, { error: created.error });
            const state = await switchTo(realResolve(created.path));
            const fresh = await listWorktrees(repo);
            return json(res, 200, {
              ...created,
              state,
              worktrees: fresh.map((w) => ({
                ...w,
                sessions: [...sessions.values()].filter((h) => h.session.workspaceRoot === w.path).length,
              })),
            });
          }
          if (body.action !== "remove" || !body.path) return json(res, 400, { error: "unknown action" });
          const target = realResolve(body.path);
          // 先禁止新回合，再检查已接受的任务。force 只授权丢弃未提交文件。
          removingWorktree = target;
          const affected = [...sessions.values()].filter(isRemoving);
          if (affected.some(h => h.running || h.compacting || h.session.jobs.busy)) {
            return json(res, 409, { error: "工作树中还有排队、运行或清理中的任务，请先取消或等待完成。" });
          }
          await Promise.all(affected.map(h => h.session.flushPersist()));
          const roots = [...connections.keys()].filter(root => isInside(target, root));
          // A local server's cwd can keep a Windows checkout open.
          if (roots.length && !(await listWorktrees(repo)).some(w => !w.isMain && path.relative(realResolve(w.path), target) === "")) {
            return json(res, 400, { error: "只能删除已登记的非主工作树。" });
          }
          await Promise.all(roots.map(root => releaseMcp(root)));
          let removed;
          try {
            removed = await removeWorktree(repo, target, body.force === true);
          } finally {
            if (!removed?.ok && !closing && opts.reloadMcp) {
              await Promise.allSettled(roots.map(root => reloadMcp(root).ready));
            }
          }
          if (!removed.ok) return json(res, 400, { error: removed.error });
          if (isRemoving(current())) await switchTo(realResolve(repo));
          for (const h of affected) sessions.delete(h.session.sessionId);
          for (const root of workspacePlugins.keys()) {
            if (!isInside(target, root)) continue;
            shutdownHosts(root);
            workspacePlugins.delete(root);
          }
          const left = await listWorktrees(repo);
          return json(res, 200, { ok: true, state: await buildState(current()), worktrees: left });
        } finally {
          removingWorktree = undefined;
          sessionActionPending = false;
        }
      }

      if (route === "/api/browse" && req.method === "GET") {
        return json(res, 200, browseDirectories(url.searchParams.get("path") ?? ""));
      }

      if (route === "/api/files" && req.method === "GET") {
        const h = current();
        return json(res, 200, await listDir(h.session.workspaceRoot, url.searchParams.get("path") ?? ""));
      }

      if (route === "/api/file" && req.method === "GET") {
        const h = current();
        const rel = url.searchParams.get("path") ?? "";
        return json(res, 200, await readWorkspaceFile(h.session.workspaceRoot, rel));
      }

      if (route === "/api/jobs" && req.method === "GET") {
        return json(res, 200, jobsFor(current().session));
      }

      if (route === "/api/jobs" && req.method === "POST") {
        const body = (await readJson(req)) as { action?: string; id?: string; session?: string };
        const h = body.session ? sessions.get(body.session) : current();
        if (!h) return json(res, 404, { error: "会话不存在" });
        if (body.action === "background") {
          if (!body.session || typeof body.id !== "string") return json(res, 400, { error: "请指定会话和正在运行的命令。" });
          if (closing || h.abort?.signal.aborted || !h.running) return json(res, 409, { error: "该任务已停止。" });
          const result = h.session.jobs.transfer(body.id);
          return json(res, result.jobId ? 200 : 409, { ok: !!result.jobId, ...result });
        }
        if (body.action === "kill" && body.id) {
          const ok = await h.session.jobs.killAndWait(body.id);
          return json(res, 200, { ok });
        }
        return json(res, 400, { error: "unknown action" });
      }

      if (req.method === "GET") {
        return serveStatic(res, route === "/" ? "/index.html" : route);
      }

      return json(res, 404, { error: "not found" });
    } catch (err) {
      // 客户端错误（坏 JSON / 超限 / 坏 URL）是 4xx，不是 500：
      // 前端据此提示"你发的东西有问题"，而不是"服务端崩了"。
      const status =
        err instanceof HttpError ? err.status : err instanceof URIError ? 400 : 500;
      if (status >= 500) logger.error("http error on " + route + ": " + (err instanceof Error ? err.message : String(err)));
      if (!res.headersSent) {
        json(res, status, { error: status >= 500 ? "internal error" : (err instanceof Error ? err.message : "bad request") });
      } else {
        res.end();
      }
    }
  });

  const actualPort = await listenHttp(server, port, host);

  // 端口只有 listen 之后才知道，所以白名单在这里填。
  const openToLan = host === "0.0.0.0" || host === "::";
  const hostNames = openToLan ? [] : [...new Set([host, "127.0.0.1", "localhost", "[::1]"])];
  for (const name of hostNames) {
    selfHosts.add((name + ":" + actualPort).toLowerCase());
    if (!name.startsWith("[")) selfOrigins.add("http://" + name + ":" + actualPort);
  }

  return {
    url: "http://" + host + ":" + actualPort + "/",
    port: actualPort,
    close: async () => {
      closing = true;
      for (const h of sessions.values()) cancelTurn(h);
      const mcpClosed = Promise.all([...connections.keys()].map(root => releaseMcp(root)));
      // 关窗口/ Ctrl+C 时进程马上要走：先等回合退出再排空落盘队列，
      // 否则最后几条消息还在 append 队列里，进程已经没了（"关掉就少一轮"）。
      await Promise.all([...sessions.values()].map(async (h) => {
        const cleanup = h.session.jobs.killAll();
        for (const deadline = Date.now() + 3000; h.running && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 10));
        await Promise.all([cleanup, h.session.flushPersist().catch(() => {})]);
        h.running = false;
        h.abort = null;
      }));
      for (const res of clients) {
        try {
          res.end();
        } catch {
          /* already closed */
        }
      }
      clients.clear();
      // 插件宿主是独立子进程，关闭时必须一起收掉，否则残留孤儿进程
      for (const root of workspacePlugins.keys()) shutdownHosts(root);
      await mcpClosed;
      // SSE / keep-alive 会把 close 拖住几秒：先掐空闲连接，再给 1s 兜底。
      server.closeIdleConnections?.();
      const timer = setTimeout(() => server.closeAllConnections?.(), 1000);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      clearTimeout(timer);
      server.closeAllConnections?.();
    },
  };
}

function relativeTo(root: string, p: string): string {
  const rel = path.relative(root, p);
  return rel && !rel.startsWith("..") ? rel.split(path.sep).join("/") : p;
}

async function listDir(root: string, rel: string) {
  const base = realResolve(root);
  const target = realResolve(path.join(base, rel || "."));
  if (!isInside(base, target)) throw new Error("path escapes the workspace");
  const entries = await readdir(target, { withFileTypes: true });
  const out = entries
    .filter((e) => !SKIP_DIRS.has(e.name))
    .map((e) => ({ name: e.name, type: e.isDirectory() ? "dir" : "file", path: path.relative(base, path.join(target, e.name)).split(path.sep).join("/") }))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
  return { path: rel, entries: out };
}

async function readWorkspaceFile(root: string, rel: string) {
  const base = realResolve(root);
  const target = realResolve(path.join(base, rel));
  if (!isInside(base, target)) throw new Error("path escapes the workspace");
  const sensitive = protectedRead(path.join(base, rel), target);
  if (sensitive?.behavior === "deny") throw new HttpError(403, sensitive.message);
  const info = await stat(target);
  if (info.isDirectory()) throw new Error("is a directory");
  if (info.size > 2_000_000) return { path: rel, content: "", truncated: true, size: info.size };
  const buf = await readFile(target);
  const binary = buf.includes(0);
  return {
    path: rel,
    content: binary ? "" : redactSecrets(buf.toString("utf8")),
    binary,
    size: info.size,
    truncated: false,
  };
}

export type { HarnessEvent };
