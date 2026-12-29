import { createHash } from "node:crypto";
import type { PermissionBehavior } from "./engine.ts";

export interface PermissionRecord {
  at: number;
  tool: string;
  origin: "main" | "subagent";
  behavior: PermissionBehavior;
  reason: string;
}

// Grants are exact, in-memory matches. Never turn a command or file name into
// a glob. Do not put arguments, file contents or command lines in the journal.
export class ApprovalStore {
  readonly history: PermissionRecord[] = [];
  private session = new Set<string>();
  private generation = 0;
  private lifetime = new AbortController();

  get revision(): number { return this.generation; }
  get size(): number { return this.session.size; }

  revoke(): void {
    this.session.clear();
    this.generation++;
    const previous = this.lifetime;
    this.lifetime = new AbortController();
    previous.abort();
  }

  record(entry: Omit<PermissionRecord, "at">): void {
    this.history.push({ at: Date.now(), ...entry });
    if (this.history.length > 100) this.history.shift();
  }

  beginTask() {
    const task = new Set<string>();
    const generation = this.generation;
    const current = () => this.generation === generation;
    return {
      current,
      signal: this.lifetime.signal,
      lookup: (key: string) => current() && (task.has(key) ? "task" : this.session.has(key) ? "session" : undefined),
      remember: (scope: "task" | "session", key: string) => {
        if (!current()) return;
        const grants = scope === "task" ? task : this.session;
        grants.add(key);
        if (grants.size > 128) grants.delete(grants.values().next().value!);
      },
      record: this.record.bind(this),
    };
  }
}

export type TaskApprovals = ReturnType<ApprovalStore["beginTask"]>;

export function grantKey(cwd: string, tool: string, input: Record<string, unknown>, target?: string): string {
  return createHash("sha256").update(JSON.stringify([cwd, tool, input, target])).digest("hex");
}
