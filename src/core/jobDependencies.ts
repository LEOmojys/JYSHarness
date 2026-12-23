import type { JobManager } from "./jobs.ts";
import type { ToolResult } from "../tools/types.ts";

// Recognise only standalone package scripts. Never guess from arbitrary shell
// fragments, script bodies, flags, or the word "test" in a command.
function script(command: string): string | undefined {
  return /^(?:npm(?:\.cmd)?[ \t]+run(?:-script)?|(?:pnpm|yarn)(?:\.cmd)?(?:[ \t]+run)?)[ \t]+(build|test:dist|test:build)$/.exec(command.trim())?.[1];
}

/** Per-session build state. Keep only identifiers, never output or children. */
export class BuildHistory {
  private latest = new Map<string, string>();
  private foreground = new Map<string, number>();

  background(cwd: string, command: string, id: string) {
    if (script(command) === "build") this.latest.set(cwd, id);
  }

  succeeded(cwd: string, id: string) {
    // Eviction of an old successful job must not break later test runs.
    if (this.latest.get(cwd) === id) this.latest.delete(cwd);
  }

  begin(cwd: string, command: string) {
    if (script(command) !== "build") return;
    this.foreground.set(cwd, (this.foreground.get(cwd) ?? 0) + 1);
    return (success: boolean, transferred: boolean) => {
      const remaining = this.foreground.get(cwd)! - 1;
      if (remaining) this.foreground.set(cwd, remaining);
      else this.foreground.delete(cwd);
      if (transferred) return;
      if (success) this.latest.delete(cwd);
      else this.latest.set(cwd, "failed");
    };
  }

  required(cwd: string, command: string, jobs: JobManager): string[] {
    if (!script(command)?.startsWith("test:")) return [];
    if (this.foreground.has(cwd)) return ["foreground"];
    const latest = this.latest.get(cwd);
    const ids = latest ? [latest] : [];
    for (const job of jobs.list()) {
      if (job.cwd === cwd && job.finishedAt === undefined && script(job.command) === "build" && job.id !== latest) {
        ids.push(job.id);
      }
    }
    return ids;
  }

  clear() { this.latest.clear(); }
}

export function dependencies(input: Record<string, unknown>, cwd: string, jobs?: JobManager): string[] {
  const declared = Array.isArray(input.depends_on) ? input.depends_on as string[] : [];
  const inferred = jobs?.builds.required(cwd, String(input.command), jobs) ?? [];
  return [...new Set([...declared, ...inferred])];
}

function blocked(reason: string): ToolResult {
  return { content: "Command NOT started. " + reason, isError: true,
    metadata: { dependencyBlocked: true, outcomeUnknown: false } };
}

/** Recheck at dispatch and again immediately before a queued child starts. */
export function checkDependencies(ids: string[], jobs?: JobManager): ToolResult | undefined {
  let pending: string | undefined;
  for (const id of ids) {
    if (id === "foreground") return blocked("A foreground build is still running. Wait for it before testing its output.");
    if (id === "failed") return blocked("The last foreground build failed. Fix and rebuild first.");
    const job = jobs?.get(id);
    if (!job) return blocked("Unknown or expired dependency " + id + ". Check JobList.");
    if (job.status === "running" || job.status === "queued") pending ??= id;
    else if (job.status !== "done" || job.exitCode !== 0) {
      return blocked("Dependency " + id + " " + job.status + ". Inspect JobOutput and resolve the failure first.");
    }
  }
  if (pending) return blocked("Dependency " + pending + " is still pending. Check JobOutput before retrying with depends_on.");
}

/** Fan out waits under one budget, then detach other listeners on first failure.
 * No new job exists while waiting, so it cannot depend on itself or consume
 * capacity required to finish its prerequisites. */
export async function waitForDependencies(
  ids: string[], jobs: JobManager | undefined, waitMs: number, signal: AbortSignal,
): Promise<ToolResult | undefined> {
  if (signal.aborted) return blocked("Dependency wait cancelled.");
  if (!jobs || waitMs === 0) return checkDependencies(ids, jobs);
  const stop = new AbortController();
  const waiting = AbortSignal.any([signal, stop.signal]);
  try {
    await Promise.all(ids.map(async id => {
      const job = await jobs.waitFor(id, waitMs, waiting);
      if (job?.status !== "done" || job.exitCode !== 0) stop.abort();
    }));
  } catch (err) {
    if (!waiting.aborted) throw err;
  } finally {
    stop.abort();
  }
  return signal.aborted ? blocked("Dependency wait cancelled.") : checkDependencies(ids, jobs);
}
