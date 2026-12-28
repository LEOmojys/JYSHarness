import { statSync } from "node:fs";
import path from "node:path";
import { fileVersion } from "../util/readCache.ts";
import { redactSecrets } from "../util/redact.ts";
import type { HarnessEvent } from "./events.ts";

export interface DelegationReport {
  handoff?: import("./taskHandoff.ts").HandoffSummary;
  review_outputs?: string[];
  task_id?: string;
  after?: string[];
  dependency_notices?: number;
  input_ref?: string;
  input_notices?: number;
  review_inputs?: string[];
  required_reviews?: number;
  tool_requests: number;
  tool_errors: number;
  modified_files: string[];
  commands: (number | "background" | "unknown")[];
  acceptance: "review" | "failed" | "verified" | "not_requested";
  pending: string[];
  verified?: string[];
  possible_overlap?: boolean;
  progress?: { warnings: number; replans: number; reduced_tests?: number; version_conflicts?: number; protected_writes?: number;
    last_test?: { passed: number; failed: number; skipped: number } };
  omitted?: number;
}

/** Only built-in tool evidence counts. No parsing of assistant text or command output.
 * A command criterion is a comparison, never an instruction to execute code. */
export class DelegationEvidence {
  private requests = 0;
  private errors = 0;
  private writes = new Map<string, string>();
  private verifiedFiles = new Map<string, string>();
  private running = new Map<string, string>();
  private commands: DelegationReport["commands"] = [];
  private exits = new Map<string, number | undefined>();

  resume() {
    this.exits.clear();
    this.verifiedFiles.clear();
  }

  record(ev: Extract<HarnessEvent, { type: "tool_start" | "tool_end" }>) {
    if (ev.type === "tool_start") {
      if (ev.name === "Bash") this.running.set(ev.id, String(ev.input.command).trim());
      return;
    }
    this.requests++;
    const { isError, metadata } = ev.result;
    if (isError) this.errors++;
    if (ev.name === "Bash") {
      const command = this.running.get(ev.id);
      this.running.delete(ev.id);
      const exit = !isError && !metadata?.outcomeUnknown && typeof metadata?.exitCode === "number"
        ? metadata.exitCode : undefined;
      this.commands.push(exit ?? (metadata?.jobId && !isError ? "background" : "unknown"));
      if (command) this.exits.set(command, exit);
    }
    if (!isError && (ev.name === "Write" || ev.name === "Edit") && Array.isArray(metadata?.observations)) {
      for (const obs of metadata.observations) {
        if (typeof obs?.path !== "string" || typeof obs.version !== "string") continue;
        this.writes.set(obs.path, obs.version);
        this.exits.clear(); // tests run before an edit cannot verify that edit
      }
    }
  }

  /** Keep only the versions explicitly promised by written: criteria. */
  outputCheck(within?: (path: string) => boolean) {
    const versions = this.verifiedFiles;
    if (!versions.size) return;
    return () => {
      try {
        for (const [file, version] of versions) {
          if (within?.(file) === false || fileVersion(statSync(file)) !== version) return false;
        }
        return true;
      } catch { return false; }
    };
  }

  finish(root: string, criteria: string[], completed: boolean, constraints: string[], checked = new Set<string>()): DelegationReport {
    const files = [...this.writes.keys()].map(p => path.relative(root, p).split(path.sep).join("/"));
    const pending = [...constraints];
    const verified: string[] = [];
    let failed = !completed || (this.requests > 0 && this.requests === this.errors);
    for (const criterion of criteria) {
      const written = /^written:\s*(.+)$/.exec(criterion);
      const command = /^command:\s*(.+)$/.exec(criterion);
      if (written) {
        const file = files.indexOf(written[1].replaceAll("\\", "/").replace(/^\.\//, ""));
        if (file >= 0) {
          const abs = path.resolve(root, files[file]);
          try {
            const version = this.writes.get(abs);
            if (version && version === fileVersion(statSync(abs))) {
              this.verifiedFiles.set(abs, version);
              verified.push(criterion);
              continue;
            }
          } catch { /* removed or unavailable */ }
        }
        failed = true;
      } else if (criterion.startsWith("json:")) {
        if (checked.has(criterion)) {
          verified.push(criterion);
          continue;
        }
        failed = true;
      } else if (command) {
        const code = this.exits.get(command[1]);
        if (code === 0) {
          verified.push(criterion);
          continue;
        }
        if (code !== undefined) failed = true;
      }
      pending.push(criterion);
    }
    const review = pending.length || this.commands.some(c => typeof c !== "number") ||
      [...this.exits.values()].some(code => code !== 0) || this.errors > 0;
    const omitted = Math.max(0, files.length - 12) + Math.max(0, this.commands.length - 12);
    return {
      tool_requests: this.requests, tool_errors: this.errors,
      modified_files: files.slice(0, 12).map(p => redactSecrets(p).slice(0, 320)),
      commands: this.commands.slice(-12),
      acceptance: failed ? "failed" : review ? "review" : criteria.length ? "verified" : "not_requested",
      pending, ...(verified.length ? { verified } : {}), ...(omitted ? { omitted } : {}),
    };
  }
}
