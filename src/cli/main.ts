#!/usr/bin/env node
/**
 * CLI front-end. The REPL is deliberately thin: all policy lives in the core.
 * Rendering is event-driven, which is why the loop can stream.
 */
import { createInterface } from "node:readline";
import { findPluginCommand } from "../plugins/commands.ts";
import { pathToFileURL } from "node:url";
import { paint, Logger } from "../util/log.ts";
import { isSandboxMode, describeSandbox, describeSandboxBackend } from "../sandbox/paths.ts";
import type { HarnessEvent } from "../core/query.ts";
import type { Session } from "../core/session.ts";
import { ordinaryPrompt, describeDecision, isPermissionMode, isApprovalPolicy, type PermissionDecision } from "../permissions/engine.ts";
import { formatRule } from "../permissions/rules.ts";
import { describeHooks } from "../hooks/hooks.ts";
import { parseArgs, createRuntime, HELP, readGlobalOption } from "./bootstrap.ts";
import { connectMcpServers } from "../mcp/index.ts";
import { changeMcpTrust, mcpIdentity } from "../mcp/trust.ts";

class Prompter {
  private rl;
  private pending: ((line: string) => void) | null = null;
  private queue: string[] = [];
  private closed = false;

  constructor() {
    this.rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    this.rl.on("line", (line) => {
      if (this.pending) {
        const resolve = this.pending;
        this.pending = null;
        resolve(line);
      } else {
        this.queue.push(line);
      }
    });
    this.rl.on("close", () => {
      this.closed = true;
      if (this.pending) {
        const resolve = this.pending;
        this.pending = null;
        resolve("");
      }
    });
  }

  ask(question: string): Promise<string> {
    if (this.closed) return Promise.resolve("");
    process.stdout.write(question);
    return new Promise<string>((resolve) => {
      this.pending = resolve;
    });
  }

  nextLine(promptText: string): Promise<string | null> {
    if (this.queue.length) {
      process.stdout.write(promptText + this.queue[0] + "\n");
      return Promise.resolve(this.queue.shift() ?? null);
    }
    if (this.closed) return Promise.resolve(null);
    process.stdout.write(promptText);
    return new Promise<string | null>((resolve) => {
      this.pending = (line) => resolve(this.closed && line === "" ? null : line);
    });
  }

  close(): void {
    this.rl.close();
  }
}

function renderToolResult(name: string, body: string, isError: boolean | undefined, durationMs: number): void {
  const head = "  " + (isError ? paint.red("x") : paint.green("+")) + " " + paint.bold(name) + paint.dim(" (" + durationMs + "ms)");
  process.stdout.write("\n" + head + "\n");
  const lines = body.split("\n").slice(0, 12);
  for (const line of lines) {
    process.stdout.write(paint.dim("    " + line.slice(0, 200)) + "\n");
  }
  const total = body.split("\n").length;
  if (total > lines.length) process.stdout.write(paint.dim("    ... " + (total - lines.length) + " more lines") + "\n");
}

/**
 * 剥掉全局 flag，得到"子命令自己的参数"与解析后的工作区。
 *
 * 为什么要单独做：`parseArgs` 会把剩余参数折叠进 prompt（那是给一次性对话用的），
 * 而子命令（skill/worktree）需要干净的 rest。之前直接把原始 argv 传下去，
 * 于是 `jys --workspace X skill list` 把 X 当成了动作名。
 */
function splitGlobalFlags(argv: string[]): { workspace: string; rest: string[] } {
  let workspace = process.cwd();
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const option = readGlobalOption(argv, i);
    if (!option || option.values.mode === "help") rest.push(a);
    else {
      workspace = option.values.workspace ?? workspace;
      i += option.size - 1;
    }
  }
  return { workspace, rest };
}
const SUBCOMMANDS = new Set(["serve", "desktop", "repl", "chat", "plugin", "check", "worktree", "skill"]);

function subcommandIndex(argv: string[]): number {
  for (let i = 0; i < argv.length;) {
    const option = readGlobalOption(argv, i);
    if (!option) return SUBCOMMANDS.has(argv[i]) ? i : -1;
    if (option.values.print) return -1;
    i += option.size;
  }
  return -1;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const subIndex = subcommandIndex(argv);
  const sub = subIndex >= 0 ? argv[subIndex] : undefined;
  const rest = subIndex >= 0 ? argv.filter((_, i) => i !== subIndex) : argv;

  if (sub === "serve" || sub === "desktop") {
    const { runServe } = await import("./serve.ts");
    await runServe(rest, sub === "desktop");
    return;
  }

  if (sub === "skill" || sub === "worktree") {
    const { workspace, rest: subRest } = splitGlobalFlags(rest);
    if (sub === "skill") {
      const { runSkill } = await import("./skill.ts");
      process.exitCode = await runSkill(subRest, workspace);
    } else {
      const { runWorktree } = await import("./worktree.ts");
      process.exitCode = await runWorktree(subRest, workspace);
    }
    return;
  }

  if (sub === "plugin") {
    const { runPlugin } = await import("./plugin.ts");
    await runPlugin(rest);
    return;
  }

  if (sub === "check") {
    const { runCheck } = await import("./check.ts");
    await runCheck(rest);
    return;
  }

  const args = parseArgs(rest);
  if (args.mode === "help") {
    console.log(HELP);
    return;
  }

  // No prompt => this is a launcher double-click: open the app window.
  // (Checking argv.length does not work: launchers prepend --workspace.)
  // The terminal stays available through "jys repl".
  if (!args.prompt && sub !== "repl" && sub !== "chat") {
    const { runServe } = await import("./serve.ts");
    await runServe(rest, true);
    return;
  }

  const logger = new Logger(args.debug ? "debug" : "warn");
  const prompter = new Prompter();
  const interactive = !args.print && !args.prompt;

  const approve = async (request: {
    toolName: string;
    input: Record<string, unknown>;
    decision: PermissionDecision;
  }) => {
    if (args.yes && ordinaryPrompt(request.decision)) return "allow" as const;
    if (!process.stdin.isTTY) return "deny" as const;
    const preview = JSON.stringify(request.input);
    console.log("");
    console.log(paint.yellow("  permission required: ") + paint.bold(request.toolName));
    console.log(paint.dim("  " + preview));
    // 统一的决策文本（ALLOW/DENY/ASK + reason），并在子 Agent 发起时标出来
    const from = (request as { origin?: string }).origin === "subagent" ? paint.yellow(" · 子 Agent 发起") : "";
    console.log(paint.dim("  " + describeDecision(request.decision)) + from);
    const remember = request.decision.canRemember;
    const prompt = remember ? "  [y] once / [t] same input this task / [a] same input this session / [n] deny > " : "  [y] once / [n] deny > ";
    const answer = (await prompter.ask(prompt)).trim().toLowerCase();
    if (remember && (answer === "t" || answer === "task")) return "task" as const;
    if (remember && (answer === "a" || answer === "always")) return "always" as const;
    if (answer === "y" || answer === "yes") return "allow" as const;
    return "deny" as const;
  };

  let runtime: Awaited<ReturnType<typeof createRuntime>>;
  try {
    runtime = await createRuntime({
      args,
      logger,
      approve,
    });
  } catch (err) {
    console.error(paint.red(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
    prompter.close();
    return;
  }

  const session = runtime.session;
  if (args.trustMcp) {
    try {
      const name = args.trustMcp;
      const cfg = runtime.settings.mcpServers?.[name];
      if (!cfg) throw new Error("找不到 MCP 服务 " + name);
      const { revision } = mcpIdentity(session.workspaceRoot, name, cfg);
      changeMcpTrust(session.workspaceRoot, cfg, { name, revision, allow: true });
    } catch (err) {
      prompter.close();
      throw err;
    }
  }
  // Keep CLI startup opt-in: a repository's stdio config can launch executables.
  const mcp = args.mcp ? await connectMcpServers(runtime.settings, logger, session.workspaceRoot) : undefined;
  if (mcp?.tools.length) session.setExtensionTools(mcp.tools);
  if (interactive) session.jobs.onFinish = job => {
    const code = job.exitCode === undefined ? "" : " exit_code=" + job.exitCode;
    console.log(paint.dim("\n  [后台任务] " + job.id + " " + job.status + code));
  };
  const resolved = runtime.resolved;
  if (args.resume) {
    console.log(paint.dim("resumed " + args.resume + " (" + session.messages.length + " messages)"));
  }

  const runPrompt = async (text: string): Promise<void> => {
    const controller = new AbortController();
    const onSigint = () => controller.abort();
    process.on("SIGINT", onSigint);
    let printedText = false;
    try {
      // 子 Agent 的进度走旁路，实时打印一行（每步一行，CLI 里够用了）。
      const live = (ev: unknown) => {
        const e = ev as { type: string; label?: string; tool?: string; step?: number; agentType?: string };
        if (e.type === "subagent_progress") {
          process.stdout.write(paint.dim("\n    [" + e.label + " · " + e.step + "] " + e.tool));
        } else if (e.type === "subagent_start") {
          process.stdout.write(paint.dim("\n    sub-agent " + e.label + " (" + e.agentType + ")"));
        }
      };
      for await (const ev of session.send(text, controller.signal, undefined, live)) {
        handleEvent(ev);
      }
    } finally {
      process.off("SIGINT", onSigint);
    }

    function handleEvent(ev: HarnessEvent): void {
      switch (ev.type) {
        case "text_delta":
          process.stdout.write(ev.text);
          printedText = true;
          break;
        case "assistant_message":
          if (printedText) process.stdout.write("\n");
          printedText = false;
          break;
        case "tool_end":
          renderToolResult(ev.name, ev.result.content, ev.result.isError, ev.durationMs);
          break;
        case "compaction":
          console.log(paint.dim("  [compaction] " + ev.applied.join("+") + " " + ev.tokensBefore + " -> " + ev.tokensAfter + " tokens"));
          break;
        case "notice":
          console.log(paint.dim("  [" + ev.level + "] " + ev.text));
          break;
        case "usage":
          logger.debug("usage in=" + ev.usage.inputTokens + " out=" + ev.usage.outputTokens);
          break;
        case "done":
          if (ev.reason === "skill_unavailable" && args.prompt) process.exitCode = 1;
          if (ev.reason !== "completed") {
            console.log(paint.yellow("  [stopped: " + ev.reason + "]" + (ev.error ? " " + ev.error.slice(0, 300) : "")));
          }
          break;
        default:
          break;
      }
    }
  };

  try {
    if (args.prompt) {
      await runPrompt(args.prompt);
      return;
    }
    banner();
    while (true) {
      const line = await prompter.nextLine(paint.cyan("\n> "));
      if (line === null) break;
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith("/")) {
        const done = await handleSlash(t, session, prompter, resolved, interactive, runtime.plugins.runtimes);
        if (done) break;
        continue;
      }
      await runPrompt(t);
    }
  } finally {
    prompter.close();
    await Promise.all((mcp?.hosts ?? []).map(host => host.close()));
    await session.jobs.killAll();
  }

  function banner(): void {
    console.log("");
    console.log(paint.bold("  JYSHarness") + paint.dim("  v0.2.0"));
    console.log(paint.dim("  model: " + resolved.model + " (" + resolved.provider.id + ")"));
    console.log(paint.dim("  " + describeSandbox({ mode: session.sandboxMode, workspaceRoot: session.workspaceRoot })));
    console.log(paint.dim("  " + describeSandboxBackend(session.sandboxMode)));
    console.log(paint.dim("  permissions: " + session.mode + "  session: " + session.sessionId));
    console.log(paint.dim("  type /help for commands, /exit to quit"));
  }
}

/** 斜杠命令分发。导出是为了让测试能逐个命令调用 —— 这层以前完全没有覆盖。 */
export async function handleSlash(
  text: string,
  session: Session,
  _prompter: Prompter,
  resolved: { provider: { id: string }; model: string; note: string },
  _interactive: boolean,
  runtimes?: readonly import("../plugins/types.ts").PluginRuntime[],
): Promise<boolean> {
  const [cmd, ...rest] = text.slice(1).split(/\s+/);
  const arg = rest.join(" ");
  switch (cmd) {
    case "exit":
    case "quit":
      return true;
    case "help":
      console.log(HELP);
      return false;
    case "status":
      console.log(paint.dim("  provider : " + resolved.provider.id + " (" + resolved.note + ")"));
      console.log(paint.dim("  model    : " + resolved.model));
      console.log(paint.dim("  session  : " + session.sessionId));
      console.log(paint.dim("  mode     : " + session.mode + " | sandbox: " + session.sandboxMode));
      console.log(paint.dim("  approval : " + (session.mode === "dontAsk" ? "never" : session.approvalPolicy) +
        " | autoApproveEdits: " + session.autoApproveEdits + " | session grants: " + session.approvals.size));
      console.log(paint.dim("  messages : " + session.messages.length + " | context ~" + session.contextTokens() + " tokens"));
      console.log(paint.dim("  tools    : " + session.tools.map((t) => t.name).join(", ")));
      return false;
    case "audit":
      for (const item of session.approvals.history) console.log(new Date(item.at).toISOString(), item.origin, item.tool, item.behavior, item.reason);
      console.log("Session grants:", session.approvals.size);
      return false;
    case "revoke":
      session.approvals.revoke();
      console.log("Temporary grants cleared.");
      return false;
    case "approval":
      if (arg && isApprovalPolicy(arg)) session.applyBehavior({ approvalPolicy: arg });
      else if (arg) console.log("Expected ask or never.");
      console.log("approval:", session.mode === "dontAsk" ? "never (legacy dontAsk)" : session.approvalPolicy);
      return false;
    case "edits":
      if (arg === "ask" || arg === "auto") session.applyBehavior({ autoApproveEdits: arg === "auto" });
      else if (arg) console.log("Expected ask or auto.");
      console.log("ordinary edits:", session.mode === "plan" || session.sandboxMode === "read-only" ? "blocked"
        : session.autoApproveEdits || session.mode === "acceptEdits" || session.mode === "bypassPermissions" ? "auto" : "ask");
      return false;
    case "mode":
      if (!arg) {
        console.log("  mode = " + session.mode + " (options: default, acceptEdits, plan, bypassPermissions, dontAsk, auto)");
      } else {
        if (!isPermissionMode(arg)) { console.log("Unknown permission mode."); return false; }
        session.setMode(arg);
        console.log(paint.dim("  mode -> " + session.mode));
      }
      return false;
    case "sandbox":
      if (!arg) console.log("  sandbox = " + session.sandboxMode + " (options: read-only, workspace-write, danger-full-access)");
      else {
        if (!isSandboxMode(arg)) { console.log("Unknown sandbox mode."); return false; }
        session.setSandbox(arg);
        console.log(paint.dim("  sandbox -> " + session.sandboxMode));
      }
      return false;
    case "compact": {
      // /compact 可选关注点：/compact 保留 API 改动
      // 这里原来写的是 line（不存在的变量）——REPL 里一敲 /compact 就 ReferenceError。
      const focus = text.slice(text.indexOf("compact") + "compact".length).trim();
      const r = await session.compactNow(focus || undefined);
      if (r.warning) {
        console.log(r.warning);
      } else if (!r.applied.length) {
        console.log(paint.dim("  context unchanged (~" + r.before + " tokens)"));
      } else {
        console.log(paint.dim("  compacted " + r.applied.join("+") + ": " + r.before + " -> " + r.after + " tokens"));
      }
      return false;
    }
    case "context":
      console.log(paint.dim("  window       : " + session.contextWindow + " (" + (session.windowOverride ? "manual" : "auto") + ")"));
      console.log(paint.dim("  auto compact : trigger " + session.compaction.softLimit + " | target " + session.compaction.targetTokens));
      console.log(paint.dim("  system prompt: " + session.systemPromptText.length + " chars"));
      console.log(paint.dim("  context      : ~" + session.contextTokens() + " tokens including tools, system and " + session.messages.length + " messages"));
      return false;
    case "cost":
      console.log(paint.dim("  turns: " + session.stats.turns + " | tools: " + session.stats.toolCalls));
      console.log(paint.dim("  tokens in/out: " + session.stats.inputTokens + "/" + session.stats.outputTokens));
      return false;
    case "clear":
      session.clear();
      console.log(paint.dim("  transcript cleared (session file kept)"));
      return false;
    case "rules": {
      const all = [...session.rules.deny, ...session.rules.ask, ...session.rules.allow];
      if (!all.length) console.log(paint.dim("  no permission rules configured"));
      for (const r of all) console.log(paint.dim("  " + r.ruleBehavior.padEnd(5) + " " + formatRule(r) + "  <- " + r.source));
      return false;
    }
    case "agents": {
      if (!session.agentTypes.length) console.log(paint.dim("  no agent types"));
      for (const t of session.agentTypes) {
        const scope = t.tools ? t.tools.join(",") : "all tools";
        console.log(paint.dim("  " + t.name.padEnd(10) + " " + t.source.padEnd(8) + " " + scope));
      }
      return false;
    }
    case "skills": {
      session.refreshSkills();
      if (!session.skills.length) console.log(paint.dim("  no skills installed"));
      for (const s of session.skills) {
        const tools = s.allowedTools?.length ? "  [allowed: " + s.allowedTools.join(",") + "]" : "";
        const policy = s.invocation ? " [" + s.invocation + "]" : "";
        console.log(paint.dim("  " + s.name.padEnd(18) + " " + s.source.padEnd(8) + policy + " " + s.description + tools));
      }
      // 告警不能吞掉：重复名/缺简介是"改了没生效"的头号原因
      for (const w of session.skillWarnings) console.log(paint.yellow("  ! " + w));
      if (session.droppedTools.length) {
        console.log(paint.yellow("  ! 工具名被内置工具挡住：" + session.droppedTools.join(", ")));
      }
      return false;
    }
    case "hooks": {
      const lines = describeHooks(session.hooks);
      if (!lines.length) console.log(paint.dim("  no hooks configured (settings.json 的 hooks 或插件注册)"));
      for (const line of lines) console.log(paint.dim("  " + line));
      return false;
    }
    case "sessions": {
      const list = await session.store.list();
      if (!list.length) console.log(paint.dim("  no stored sessions"));
      for (const s of list.slice(0, 15)) {
        console.log(paint.dim("  " + s.id + "  " + (s.preview || "").slice(0, 60)));
      }
      return false;
    }
    case "resume":
      console.log(paint.dim("  resume requires a fresh process: jys --resume <id>"));
      return false;
    default: {
      // 插件命令：/demo-ping 这类由插件 registerCommand() 注册。
      // 放在 default 分支而不是预先枚举 —— 插件是动态的，枚举不可能覆盖。
      const hit = await findPluginCommand(session.workspaceRoot, cmd, arg, runtimes);
      if (hit) {
        console.log(hit.output);
        return false;
      }
      console.log(paint.dim("  unknown command: /" + cmd + " (try /help)"));
      return false;
    }
  }
}

// 只有"被当作程序执行"时才启动 CLI。
// 之前这里是裸的 main()：任何 import 这个模块的代码（比如测试）都会真的把 REPL
// 跑起来并挂在 stdin 上 —— 界面上表现为"测试永远不结束"。
const invokedPath = process.argv[1];
const isEntryPoint = Boolean(invokedPath) && pathToFileURL(invokedPath).href === import.meta.url;

if (isEntryPoint) {
  main().catch((err) => {
    console.error(paint.red("fatal: " + (err instanceof Error ? err.stack ?? err.message : String(err))));
    process.exitCode = 1;
  });
}
