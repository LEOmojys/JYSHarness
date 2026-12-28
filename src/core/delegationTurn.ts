import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { stableKey } from "../util/async.ts";
import { fileVersion } from "../util/readCache.ts";
import { TaskBudget } from "./taskBudget.ts";
import { TaskBoard } from "./taskBoard.ts";
import { SharedEdits } from "./sharedEdits.ts";
import { delegation, type Delegation } from "./delegation.ts";
import { resolveAgentType, type AgentType } from "./agents.ts";
import type { SubagentOutcome } from "./session.ts";
import type { Tool, ToolResult } from "../tools/types.ts";
import type { HarnessSettings } from "./config.ts";

/** Description is a UI label. Preserve the prompt verbatim (including code
 * indentation), role, constraints and criteria. Never log the input. */
export function delegationKey(input: Record<string, unknown>) {
  const { description, scope, type, fresh, ...rest } = input;
  const paths = Array.isArray(scope) ? scope.map(p => path.posix.normalize(String(p).replaceAll("\\", "/")).replace(/\/$/, "")).sort() : scope;
  return createHash("sha256").update(stableKey({ ...rest, type: type || "general", scope: paths })).digest("hex");
}

export function childTools(tools: Tool[], role: AgentType, task: ReturnType<typeof delegation>) {
  return task.tools(tools.filter(t => t.name !== "Agent" && t.name !== "SearchHistory" && t.name !== "ReadHandoff" &&
    (!role.tools || role.tools.includes(t.name))));
}

type Entry = { outcome: SubagentOutcome; files: Map<string, string> };

/** Only a closed set of successful Read observations can be revalidated.
 * A directory search, unseen approval, failed lookup or changing version
 * must not become evidence for a later request. */
export class ReadEvidence {
  files = new Map<string, string>();
  valid = true;
  record(name: string, result: ToolResult) {
    const obs = result.metadata?.observations;
    if (name !== "Read" || result.isError || !Array.isArray(obs) || obs.length !== 1 || this.files.size >= 64) {
      this.valid = false;
      return;
    }
    const { path: file, version } = obs[0];
    if (typeof file !== "string" || typeof version !== "string" ||
      (this.files.has(file) && this.files.get(file) !== version)) this.valid = false;
    else this.files.set(file, version);
  }
}

/** Lifetime is one Session.send, never shared across user requests. */
export class DelegationTurn {
  readonly handoffs = new Map<string, import("./taskHandoff.ts").TaskHandoff>();
  readonly board = new TaskBoard();
  readonly edits = new SharedEdits();
  readonly budget: TaskBudget;
  readonly inherited: Delegation;
  readonly max: number;
  private started = 0;
  private cache = new Map<string, Entry>();
  private recent: { area: string; terms: Set<string> }[] = [];

  constructor(settings: HarnessSettings, inherited: Delegation) {
    this.budget = new TaskBudget(settings.taskTokenBudget);
    this.max = settings.maxDelegations ?? 8;
    this.inherited = inherited;
  }

  access(input: Record<string, unknown>, root: string, types: AgentType[], tools: Tool[]) {
    if (!input.scope && !this.inherited.scope) return;
    const resolved = resolveAgentType(types, input.type as string);
    if ("error" in resolved) return;
    try {
      const task = delegation(root, "", input, this.inherited);
      return {
        paths: task.scope.map(p => path.resolve(root, p)).filter(p => !task.watch.some(file => !path.relative(file, p))),
        write: childTools(tools, resolved.type, task).some(t => t.name === "Edit" || t.name === "Write"),
      };
    } catch { return; } // runSubagent returns the validation failure before making a request
  }

  admit(): SubagentOutcome | undefined {
    if (this.started >= this.max) return {
      ok: false, reason: "delegation_limit",
      summary: "Delegation limit reached (" + this.max + "). Finish directly using available evidence.",
    };
    if (!this.budget.available(true)) return {
      ok: false, reason: "blocking_limit", summary: "Token budget reserved for parent review. Do not delegate again.",
    };
    this.started++;
  }

  /** A lexical hint only. Similar instructions can have opposite intent. */
  similar(type: string, scope: string[], prompt: string) {
    const text = prompt.slice(0, 1024).toLowerCase().replace(/\s+/g, " ").trim();
    if (text.length < 12) return false;
    const area = stableKey([type, scope.slice().sort()]);
    const terms = new Set<string>();
    for (let i = 2; i < text.length; i++) terms.add(text.slice(i - 2, i + 1));
    const overlap = this.recent.some(previous => {
      if (previous.area !== area) return false;
      let common = 0;
      for (const term of terms) if (previous.terms.has(term)) common++;
      return 2 * common >= 0.85 * (terms.size + previous.terms.size);
    });
    if (this.recent.length >= 16) this.recent.shift();
    this.recent.push({ area, terms });
    return overlap;
  }

  reuse(key: string, within: (p: string) => boolean): SubagentOutcome | undefined {
    const entry = this.cache.get(key);
    if (!entry) return;
    try {
      for (const [file, version] of entry.files) {
        if (!within(file) || fileVersion(statSync(file)) !== version) {
          this.cache.delete(key);
          return;
        }
      }
      return { ...structuredClone(entry.outcome), reused: true };
    } catch {
      this.cache.delete(key);
    }
  }

  save(key: string, reads: ReadEvidence, outcome: SubagentOutcome) {
    if (outcome.ok && !outcome.report?.review_inputs && reads.valid && reads.files.size && this.cache.size < 16) {
      this.cache.set(key, { outcome: structuredClone(outcome), files: reads.files });
    }
  }
}
