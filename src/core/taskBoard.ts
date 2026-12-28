import path from "node:path";
import { statSync } from "node:fs";
import { fileVersion } from "../util/readCache.ts";
import { redactSecrets } from "../util/redact.ts";
import { isInside } from "../sandbox/paths.ts";
import type { PreparedCall } from "../tools/registry.ts";
import type { ToolResult } from "../tools/types.ts";
import { asCompleted } from "../util/async.ts";
import { InputReviews } from "./inferredInputs.ts";

type Status = "waiting" | "running" | "completed" | "blocked" | "failed" | "stale";
type Task = { status: Status; after: string[]; current?: () => boolean };
type Outcome = { result: ToolResult; durationMs: number };

/** Only acknowledge a version returned by the permission-checked built-in Read.
 * No file contents, sibling text or paths chosen by a publisher are forwarded. */
export class WatchedFiles {
  private files = new Map<string, { version?: string; notified?: string }>();
  private revision = 0;
  private outputs = new Map<string, number>();
  private within: (file: string) => boolean;
  private root: string;
  private remaining = 2048;
  notices = 0;

  constructor(root: string, paths: string[], within: (file: string) => boolean) {
    this.root = root;
    this.within = within;
    for (const file of paths) this.files.set(file, {});
  }

  read(result: ToolResult) {
    const observations = result.metadata?.observations;
    if (result.isError || !Array.isArray(observations)) return;
    for (const [file, state] of this.files) {
      const obs = observations.find(o => typeof o.path === "string" && !path.relative(file, o.path));
      if (typeof obs?.version === "string") {
        if (state.version && state.version !== obs.version) this.revision++;
        state.version = obs.version;
        state.notified = undefined;
      }
    }
  }

  wrote(result: ToolResult) {
    const observations = result.metadata?.observations;
    if (result.isError || !Array.isArray(observations)) return;
    for (const obs of observations) {
      if (typeof obs.path === "string") this.outputs.set(obs.path, this.revision);
    }
  }

  reconciled() {
    for (const revision of this.outputs.values()) if (revision !== this.revision) return false;
    return this.ready();
  }

  private current(file: string) {
    try {
      if (this.within(file)) return fileVersion(statSync(file));
    } catch { /* unavailable observations can never authorize a write */ }
    return "unavailable";
  }

  ready() {
    for (const [file, state] of this.files) {
      if (!state.version || state.version !== this.current(file)) return false;
    }
    return true;
  }

  writeError(target: string) {
    for (const file of this.files.keys()) {
      if (isInside(file, target) || isInside(target, file)) return "Watched dependencies are read-only.";
    }
    if (!this.ready()) return "Read all watched dependencies again before editing. A required version is missing or stale.";
  }

  notice(): string {
    if (this.remaining <= 0 || this.notices >= 4) return "";
    const changed: string[] = [];
    for (const [file, state] of this.files) {
      if (!state.version) continue;
      const version = this.current(file);
      if (version === state.version || version === state.notified) continue;
      state.notified = version;
      changed.push(path.relative(this.root, file).split(path.sep).join("/"));
    }
    if (!changed.length) return "";
    const text = "Dependency changed. Read again and update prior outputs before finishing: " + redactSecrets(JSON.stringify(changed));
    const message = text.length <= this.remaining ? text : "Dependencies changed. Re-read all watched files.";
    if (message.length > this.remaining) return "";
    this.remaining -= message.length;
    this.notices++;
    return message;
  }
}

/** A user turn owns a bounded task namespace. Waiting on dependencies never
 * takes a tool or agent slot. Keep the original model call IDs for handoff. */
export class TaskBoard {
  readonly reviews = new InputReviews();
  private tasks = new Map<string, Task>();
  private invalidated = new Set<string>();

  register(calls: PreparedCall[]) {
    const names = new Map<string, PreparedCall[]>();
    for (const call of calls) {
      const id = call.request.input?.task_id;
      if (call.request.name !== "Agent" || typeof id !== "string") continue;
      const group = names.get(id) ?? [];
      group.push(call);
      names.set(id, group);
    }
    const ambiguous = new Set<string>();
    for (const [id, group] of names) {
      if (group.length !== 1 || this.tasks.has(id) || this.tasks.size >= 128) {
        for (const call of group) call.validationError = "Duplicate task_id or task registry full. Use unique IDs.";
        ambiguous.add(id);
        continue;
      }
      if (group[0].validationError || group[0].errorResult) continue;
      this.tasks.set(id, { status: "waiting", after: [...(group[0].request.input.after as string[] ?? [])] });
    }
    // An invalid re-declaration must never fall back to an earlier success.
    if (ambiguous.size) for (const [id, group] of names) {
      if (ambiguous.has(id)) continue;
      const task = this.tasks.get(id);
      const conflict = task?.after.find(dep => ambiguous.has(dep));
      if (task && conflict) {
        task.status = "blocked";
        group[0].validationError = "Ambiguous prerequisite: " + conflict;
      }
    }
  }

  attach(id: string, current: () => boolean) {
    const task = this.tasks.get(id);
    if (task?.status === "running") task.current = current;
  }

  canRun(id: string) {
    const task = this.tasks.get(id);
    if (task?.status !== "running") return false;
    const checked = new Set<string>();
    return task.after.every(dep => this.current(dep, checked));
  }

  denied(call: PreparedCall) {
    if (call.request.name !== "Agent" || call.validationError || call.errorResult) return;
    const id = call.request.input.task_id;
    const task = typeof id === "string" && this.tasks.get(id);
    if (task && task.status === "waiting") task.status = "blocked";
  }

  // Only successful nodes can have successful descendants. Check each ancestor
  // once per sweep, including diamonds and reverse declaration order.
  private current(id: string, checked: Set<string>): boolean {
    const task = this.tasks.get(id);
    if (task?.status !== "completed") return false;
    if (checked.has(id)) return true;
    checked.add(id);
    if (task.after.some(dep => !this.current(dep, checked)) || task.current?.() === false) {
      task.status = "stale";
      this.invalidated.add(id);
      return false;
    }
    return true;
  }

  warnings() {
    const checked = new Set<string>();
    for (const id of this.tasks.keys()) this.current(id, checked);
    if (!this.invalidated.size) return "";
    const ids = [...this.invalidated];
    this.invalidated.clear();
    return "Stale dependencies after completion: " + ids.slice(0, 16).join(", ") +
      (ids.length > 16 ? " and others" : "") + ". Recheck affected work before accepting it.";
  }

  async *schedule(calls: PreparedCall[], limit: number, run: (call: PreparedCall) => Promise<Outcome>) {
    const idOf = (c: PreparedCall) => c.request.name === "Agent" ? c.request.input.task_id as string | undefined : undefined;
    if (!calls.some(idOf)) {
      yield* asCompleted(calls, limit, run);
      return;
    }
    const waiting = new Set(calls);
    const active = new Map<PreparedCall, Promise<{ item: PreparedCall; value: Outcome }>>();
    const pending = new Set(calls.map(idOf).filter(Boolean));
    try {
      while (waiting.size || active.size) {
        const checked = new Set<string>();
        for (const call of waiting) {
          if (active.size >= limit) break;
          const id = idOf(call);
          const task = id && this.tasks.get(id);
          const missing = task && task.after.filter(dep => !this.current(dep, checked));
          if (missing && missing.length && missing.every(dep => pending.has(dep))) continue;
          waiting.delete(call);
          if (task) task.status = "running";
          const work = missing && missing.length ? Promise.resolve(blocked(missing)) : run(call);
          active.set(call, work.then(value => ({ item: call, value })));
        }
        if (!active.size) {
          // All remaining entries depend directly or transitively on a cycle.
          for (const item of waiting) {
            const task = this.tasks.get(idOf(item)!)!;
            task.status = "blocked";
            yield { item, value: blocked(task.after, true) };
          }
          return;
        }
        const outcome = await Promise.race(active.values());
        active.delete(outcome.item);
        const id = idOf(outcome.item);
        if (id) {
          pending.delete(id);
          const task = this.tasks.get(id)!;
          const result = outcome.value.result;
          const report = result.metadata?.report as import("./delegationReport.ts").DelegationReport | undefined;
          task.status = result.metadata?.dependencyBlocked || result.metadata?.reason === "blocked" || report?.review_outputs?.length ? "blocked" :
            result.isError ? "failed" : "completed";
        }
        yield outcome;
      }
    } finally {
      await Promise.allSettled(active.values());
    }
  }
}

function blocked(ids: string[], cycle = false): Outcome {
  return { durationMs: 0, result: {
    content: (cycle ? "Dependency cycle: " : "Prerequisite unavailable or unsuccessful: ") +
      ids.join(", ") + ". Task not started. Resolve dependencies and delegate with a new ID.",
    isError: true, metadata: { dependencyBlocked: true, reason: "blocked" },
  } };
}
