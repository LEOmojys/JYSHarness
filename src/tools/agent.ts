/**
 * Sub-agent tool (ch.11). The child starts from an EMPTY message list, gets its
 * own tool loop and its own budget, and returns a summary and host evidence. That isolation
 * is the point: exploratory noise never enters the parent transcript.
 */
import { str, type Tool } from "./types.ts";
import { resolveAgentType } from "../core/agents.ts";
import { validateDelegation } from "../core/delegation.ts";

const lines = { type: "array", items: { type: "string" } };

export const AgentTool: Tool = {
  name: "Agent",
  description:
    "Delegate self-contained work without chat history. Verify results. Use after for ordering and watch for shared input changes.",
  inputSchema: {
    type: "object",
    properties: {
      description: { type: "string" },
      prompt: { type: "string" },
      task_id: { type: "string", description: "Unique in this user turn. Use a new ID on retry." },
      after: { ...lines, description: "Requires task_id. Up to 8 successful task IDs in this parallel batch or earlier." },
      watch: { ...lines, description: "Requires task_id. Up to 8 read-only files, each also listed explicitly in scope." },
      fresh: { type: "boolean", description: "Skip reuse." },
      recover: { type: "boolean", description: "Named tasks: one bounded handoff for missing scoped written: outputs (default). False disables it. True also permits repairing one written: output after a declared single-file Node test fails." },
      constraints: lines,
      acceptance_criteria: { ...lines, description: 'written:path, command:cmd (exit 0), or parent checks. For JSON outputs add json:path.json {"field":100} alongside written:path.json to check expected top-level scalar fields. Missing checks after partial recovery block dependents.' },
      scope: { ...lines, description: "Workspace-relative I/O allowlist. No shell/extensions." },
      type: {
        type: "string",
        description: "explore (read), plan, general or custom.",
      },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: () => true,
  validate(input) {
    if (!str(input, "prompt").trim()) return "prompt must not be empty";
    return validateDelegation(input);
  },
  async call(input, ctx) {
    if (!ctx.runSubagent) {
      return { content: "Error: sub-agents are not enabled in this session.", isError: true };
    }
    if (ctx.depth >= 2) {
      return { content: "Error: maximum sub-agent depth (2) reached.", isError: true };
    }
    const prompt = str(input, "prompt");
    const description = str(input, "description", "sub-agent");
    const type = str(input, "type", "general") || "general";

    // 类型必须在可用列表里：拼错就报错并列出可用项，而不是静默用 general
    // （静默退化会让用户以为自己在用只读 Agent，实际拿到了全部工具）。
    const known = ctx.agentTypes ?? [];
    const resolved = known.length ? resolveAgentType(known, type) : null;
    if (resolved && "error" in resolved) return { content: resolved.error, isError: true };
    const typeName = resolved && "type" in resolved ? resolved.type.name : type;

    const started = Date.now();
    try {
      // 把父轮次的 signal 传下去：用户按停时子 Agent 必须一起停。
      const out = await ctx.runSubagent(prompt, { description, signal: ctx.signal, type: typeName, fresh: input.fresh === true,
        task_id: input.task_id as string | undefined, recover: input.recover as boolean | undefined,
        after: input.after as string[] | undefined, watch: input.watch as string[] | undefined,
        constraints: input.constraints as string[] | undefined, scope: input.scope as string[] | undefined,
        acceptance_criteria: input.acceptance_criteria as string[] | undefined });
      const outcome = typeof out === "string" ? { summary: out, ok: true } : out;
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      const head = outcome.ok ? "subagent_result" : "subagent_failure";
      const reason = outcome.ok ? "" : " reason=" + JSON.stringify(outcome.reason ?? "failed");
      const quoted = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
      const evidence = outcome.report ? "\nHost report: " + quoted(outcome.report) +
        (outcome.report.review_outputs?.length ? "\nParent: recovered files lack content checks. Dependents blocked. Read and verify against the user requirements before scheduling follow-up work." : "") +
        (outcome.report.review_inputs?.length ? "\nParent: check whether changed inputs affected the result. Do not assume the old output is current." : "") +
        (outcome.report.acceptance === "review" ? "\nParent: check constraints and pending criteria independently. Verify or report unresolved items." : "") : "";
      const summary = quoted(outcome.summary);
      const content =
        "<" + head + " duration=" + JSON.stringify(secs + "s") + reason + (outcome.reused ? ' reused="true"' : "") + ">" + evidence + "\nChild summary: " + summary + "\n</" + head + ">";
      // 失败必须是 isError：否则父模型会以为"子 Agent 说完了"而继续往下走。
      return { content, isError: !outcome.ok, metadata: { durationMs: Date.now() - started, subagentOk: outcome.ok,
        reused: outcome.reused, report: outcome.report, reason: outcome.reason,
        resourceBlocked: outcome.reason === "delegation_limit" || outcome.reason === "blocking_limit" || outcome.reason === "stalled" } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: "Sub-agent failed: " + message, isError: true };
    }
  },
};

export const agentTools: Tool[] = [AgentTool];
