import { detectBackend } from "../sandbox/policy.ts";
import { formatCommandResult, runCommand } from "../sandbox/commands.ts";
import { classifyCommand, splitShellSegments } from "../permissions/classify.ts";
import { bool, num, str, type Tool } from "./types.ts";
import { resultHint } from "./resultAccess.ts";
import { checkDependencies, dependencies } from "../core/jobDependencies.ts";

/** 命令"首词"是纯读取类时才拦截；管道尾部的 Select-Object 之类不会误伤。 */
const SHELL_FILE_READ = /^[ 	]*(cat|type|more|head|tail|wc|nl|findstr|select-string|get-content|gc|ls|dir|get-childitem|tree)(?![a-z])/i;

const READONLY_SHELL_HEADS = new Set([
  "get-childitem", "get-content", "get-item", "get-itemproperty", "get-location",
  "select-string", "test-path", "resolve-path", "measure-object", "sort-object",
  "where-object", "select-object", "format-table", "format-list", "out-string",
  "write-output", "ls", "cat", "grep", "head", "tail", "wc", "stat", "file",
]);
const SHELL_WRITE_MARKERS = /(^|\s)(rm|del|erase|mv|move|cp|copy|mkdir|md|touch|chmod|chown|sed|truncate)\s|set-content|add-content|out-file|new-item|remove-item|move-item|copy-item|rename-item|clear-content|tee\b|>>?\s*\S/i;

/**
 * 只读 shell 命令的并行判定：分类器只认白名单里的命令；PowerShell 的大量只读
 * cmdlet 会被判 moderate（不进 auto 放行），但它们确实不改文件，理应能和 Read/
 * Grep 并行。这里只影响"同批能不能并发"，不改变权限分类，不放宽自动批准。
 */
function isReadOnlyShell(command: string): boolean {
  if (!command.trim() || SHELL_WRITE_MARKERS.test(command)) return false;
  const segments = splitShellSegments(command);
  if (segments.length === 0) return false;
  return segments.every((segment) => {
    const head = segment.split(/\s+/)[0]!.replace(/^["']|["']$/g, "").toLowerCase();
    return READONLY_SHELL_HEADS.has(head);
  });
}

export const BashTool: Tool = {
  name: "Bash",
  description:
    "Non-interactive shell (Windows PowerShell, POSIX bash). Returns exit_code, stdout and stderr. " +
    "Use for builds, tests, git and processes. Prefer Read/Grep/Glob/Edit for files.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string" },
      description: { type: "string", description: "Short purpose for user." },
      timeout_ms: { type: "number", description: "Default 120000." },
      timeout: { type: "number", description: "Alias of timeout_ms." },
      run_in_background: { type: "boolean", description: "Use returned ID with JobOutput/JobKill. Do not resubmit." },
      depends_on: {
        type: "array", items: { type: "string", pattern: "^job_[1-9][0-9]{0,15}$" }, minItems: 1, maxItems: 8,
        description: "Required background job IDs. All must succeed first.",
      },
      dependency_wait_ms: { type: "integer", minimum: 0, maximum: 120000,
        description: "Total wait, default 30000. Zero checks now." },
    },
    required: ["command"],
  },
  isReadOnly: false,
  isDestructive: true,
  // 只读命令（分类器判定 safe）可以和同批的 Read/Grep 并行；写命令仍独占串行。
  // 判定用与 plan 模式同一套分类器，避免"看着安全其实会写"的命令混进并行批次。
  isConcurrencySafe: (input: Record<string, unknown>) => {
    const command = typeof input.command === "string" ? input.command : "";
    if (input.run_in_background || !command.trim() || /[<>{}()\x60]|--output\b/.test(command)) return false;
    try {
      return isReadOnlyShell(command) || classifyCommand(command).risk === "safe";
    } catch {
      return false;
    }
  },
  // 命令输出最容易失控（cat 一个日志就几百 KB）：30k 字符 ≈ 8k token
  maxOutputChars: 30_000,
  validate(input) {
    const cmd = str(input, "command");
    if (!cmd.trim()) return "command must not be empty";
    const ids = input.depends_on;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > 8 || new Set(ids).size !== ids.length)) {
      return "depends_on must contain 1 to 8 distinct background job IDs";
    }
    return null;
  },
  toolCheck(input, ctx) {
    // 用 shell 读文件是长任务里最常见的一类浪费：没有行号、不能分段、输出不可控。
    // 这里直接拒绝并给出替代工具，比在提示里请求它"优先用 Read"有效得多。
    const readOnlyShell = str(input, "command").trim();
    if (SHELL_FILE_READ.test(readOnlyShell)) {
      return {
        behavior: "deny",
        reason: "tool_check_deny",
        message:
          "Use Read (to open), Grep (to search) or Glob (to list) instead of shell file reading. " +
          "Those tools give line numbers, offsets and bounded output.",
      };
    }
    if (ctx.sandbox.mode === "read-only") {
      if (detectBackend().kind === "none") {
        return { behavior: "deny", reason: "tool_check_deny", message: "缺少系统沙箱，无法在只读模式下执行终端命令。" };
      }
      return {
        behavior: "ask",
        reason: "tool_check_ask",
        message: "只读模式下运行终端命令需要确认，批准后仍使用只读沙箱。",
      };
    }
    return null;
  },
  async call(input, ctx) {
    const command = str(input, "command");
    const check = () => checkDependencies(dependencies(input, ctx.cwd, ctx.jobs), ctx.jobs);
    const blocked = check();
    if (blocked) return blocked;
    const active = ctx.jobs?.runningCommand(command, ctx.cwd);
    if (active) return {
      content: "Already submitted as " + active.id + ". Check JobOutput before dependent work. Do not resubmit.",
      metadata: { jobId: active.id, existingJob: true },
    };
    if (bool(input, "run_in_background", false)) {
      if (!ctx.jobs) return { content: "Background jobs are not enabled in this session.", isError: true };
      ctx.signal.throwIfAborted();
      const job = ctx.jobs.start(command, {
        cwd: ctx.cwd, policy: ctx.sandbox, signal: ctx.signal,
        checkApproval: () => ctx.checkApproval?.() !== false && !check(),
        output: ctx.results?.capture(8_000),
      });
      if (job.status === "failed") return {
        content: job.output, isError: true, metadata: { jobId: job.id, resourceBlocked: job.resourceBlocked },
      };
      if (job.status === "queued") return {
        content: "queued " + job.id + "：" + job.waitReason + "。任务尚未启动，无需重复提交，可用 JobOutput 查询或 JobKill 取消。后续依赖命令请传 depends_on=[\"" + job.id + "\"].",
        metadata: { jobId: job.id, queued: true },
      };
      return {
        content: "started " + job.id + " in the background. Use JobOutput with job_id=" + job.id + " to read it, JobKill to stop it. For dependent commands set depends_on=[\"" + job.id + "\"].",
        metadata: { jobId: job.id },
      };
    }
    // 模型有时会按 Claude Code 的习惯传 timeout（毫秒）；两个名字都接受。
    const timeoutMs = num(input, "timeout_ms", num(input, "timeout", 120_000));
    const output = ctx.results?.capture();
    const options = { output, cwd: ctx.cwd, timeoutMs, signal: ctx.signal, policy: ctx.sandbox };
    const finishBuild = ctx.jobs?.builds.begin(ctx.cwd, command);
    let completed;
    try {
      completed = ctx.transferable && ctx.jobs && output
        ? await ctx.jobs.runForeground(command, { ...options, checkApproval: ctx.checkApproval })
        : await runCommand(command, options).then(async result => ({ result, ref: await output?.finish() }),
          async err => { await output?.finish(); throw err; });
    } finally {
      finishBuild?.(!!completed && "result" in completed && completed.result.exitCode === 0 && !completed.result.timedOut,
        !!completed && "jobId" in completed);
    }
    if ("jobId" in completed) return {
      content: "User moved this running command to the background as " + completed.jobId +
        ". It has NOT completed. Check JobOutput or set depends_on=[\"" + completed.jobId + "\"] for dependent commands. Do not resubmit.",
      metadata: { jobId: completed.jobId, backgrounded: true },
    };
    const { result, ref } = completed;
    if (result.resourceBlocked) return { content: result.stderr, isError: true, metadata: { resourceBlocked: true } };
    const content = formatCommandResult(result, ref ? 6_000 : 30_000) + (ref ? resultHint(ref) :
      output && (result.truncated || result.stdout.length + result.stderr.length > 20_000) ?
        "\n[Long output could not be saved for lookup.]" : "");
    return { content, isError: result.timedOut || undefined, metadata: { exitCode: result.exitCode,
      ...(result.timedOut ? { outcomeUnknown: true } : {}), ...(ref ? { resultRef: ref } : {}) } };
  },
};

export const shellTools: Tool[] = [BashTool];
