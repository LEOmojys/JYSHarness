import { lstatSync } from "node:fs";
import path from "node:path";
import { isInside } from "../sandbox/paths.ts";
import { protectedRead } from "../sandbox/readPolicy.ts";
import type { ToolResult } from "../tools/types.ts";
import { fileVersion } from "../util/readCache.ts";
import { redactSecrets } from "../util/redact.ts";
import type { DelegationReport } from "./delegationReport.ts";
import type { JsonCheck } from "./delegation.ts";
import { CompletionReview, InputEvidence } from "./inputReview.ts";

type Input = { file: string; version: string; notified?: boolean; since: number; review?: number };
const key = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;
const MAX_FILES = 32;
const MAX_COMPLETED = 256;

// Metadata only. Share directory checks within one synchronous sweep and
// reject links, including a directory swapped after the original read.
export function versions(root: string) {
  const dirs = new Set<string>();
  return (file: string): string | undefined => {
    if (!isInside(root, file)) return;
    try {
      let dir = root;
      for (const part of ["", ...path.relative(root, path.dirname(file)).split(path.sep)]) {
        dir = path.join(dir, part);
        if (dirs.has(dir)) continue;
        if (!lstatSync(dir).isDirectory()) return;
        dirs.add(dir);
      }
      const info = lstatSync(file);
      if (info.isFile() && info.nlink === 1) return fileVersion(info);
    } catch { /* removed or inaccessible */ }
  };
}

function display(root: string, file: string) {
  const rel = path.relative(root, file).split(path.sep).join("/");
  return redactSecrets(rel).replace(/[\x00-\x1f<>]/g, "?").slice(0, 120);
}

/** Observations do not grant permissions or add scheduling edges. */
export class InferredInputs {
  private readonly evidence = new InputEvidence();
  private readonly root: string;
  private readonly explicit: Set<string>;
  private readonly inputs = new Map<string, Input>();
  private readonly outputs = new Map<string, number>();
  private writes = 0;
  private notices = 0;
  private remaining = 1024;

  constructor(root: string, watch: string[]) {
    this.root = root;
    this.explicit = new Set(watch.map(key));
  }

  observe(root: string, file: string, version: string, text: string, write: boolean) {
    // watch owns the reminders, but directly linked outputs still need a final review.
    this.evidence.observe(root, file, version, text, write);
  }

  /** Reuse the bounded, non-sensitive snapshot taken at atomic commit. No disk reads. */
  matches(check: JsonCheck) {
    const output = this.evidence.written.get(check.file);
    const fields = output?.fields;
    return !!fields && versions(this.root)(check.file) === output.version &&
      check.entries.every(([k, v]) => Object.hasOwn(fields, k) && Object.is(fields[k], v));
  }

  record(name: string, result: ToolResult) {
    const observations = name === "Grep" ? result.metadata?.searchInputs ?? result.metadata?.observations : result.metadata?.observations;
    if (result.isError || !Array.isArray(observations)) return;
    const writing = name === "Write" || name === "Edit";
    if (!writing && name !== "Read" && name !== "Grep") return;
    for (const obs of observations) {
      if (typeof obs?.path !== "string" || typeof obs.version !== "string") continue;
      const file = obs.path, id = key(file);
      if (!path.isAbsolute(file) || !isInside(this.root, file) || this.explicit.has(id)) continue;
      const prior = this.inputs.get(id);
      if (writing) {
        this.outputs.set(id, ++this.writes);
        // A successful local edit acknowledges its own version, never a sibling's.
        if (prior) this.inputs.set(id, { file, version: obs.version, since: this.writes });
        continue;
      }
      if (!prior) {
        // Broad searches must leave room for deliberate Read calls.
        if (this.inputs.size >= (name === "Grep" ? 8 : MAX_FILES) || protectedRead(file, file)) continue;
        this.inputs.set(id, { file, version: obs.version, since: this.writes });
      } else if (name === "Read" && prior.version !== obs.version) {
        // Re-reading is enough for a lookup. If outputs were already written,
        // flag those that haven't been revised since the new read.
        prior.version = obs.version;
        prior.notified = undefined;
        if (this.writes > prior.since) prior.review = this.writes;
      }
    }
  }

  notice() {
    if (this.notices >= 3 || this.remaining <= 0) return "";
    const changed: string[] = [];
    const current = versions(this.root);
    for (const input of this.inputs.values()) {
      if (input.notified || input.version === current(input.file)) continue;
      changed.push(display(this.root, input.file));
      input.notified = true;
    }
    if (!changed.length) return "";
    const prefix = "Previously read files changed. Skip background or unrelated files. Re-read only inputs that affect your result and update it if needed. Paths: ";
    let text = prefix + JSON.stringify(changed.slice(0, 5)) + (changed.length > 5 ? " and others" : "");
    if (text.length > this.remaining) text = "Previously read files changed. Recheck relevant inputs.";
    if (text.length > this.remaining) return "";
    this.remaining -= text.length;
    this.notices++;
    return text;
  }

  finish(report: DelegationReport, completed: InputReviews) {
    if (this.notices) report.input_notices = this.notices;
    if (report.acceptance === "failed") return;
    const review: string[] = [];
    const current = versions(this.root);
    completed.gate.register(this.evidence, current, report);
    for (const { file, version, since, review: until } of this.inputs.values()) {
      const now = current(file);
      if (now !== version || (until !== undefined &&
        [...this.outputs.values()].some(write => write > since && write <= until))) {
        review.push(display(this.root, file));
      }
      if (now === version) completed.track(file, now, report);
    }
    if (review.length) {
      report.review_inputs = review.slice(0, 5);
      if (review.length > 5) report.omitted = (report.omitted ?? 0) + review.length - 5;
      report.acceptance = "review";
    }
  }
}

/** One parent turn. Share one version check per path across completed readers.
 * Retire each affected result once, even if the file changes repeatedly. */
export class InputReviews {
  readonly gate = new CompletionReview();
  private files = new Map<string, Map<string, string>>();
  private entries = 0;
  private next = 0;
  private notices = 0;

  required(root: string) {
    return this.gate.pending(versions(root), file => display(root, file));
  }

  track(file: string, version: string, report: DelegationReport) {
    if (this.entries >= MAX_COMPLETED) return;
    const ref = report.task_id ?? (report.input_ref ??= "#" + ++this.next);
    const readers = this.files.get(file) ?? new Map<string, string>();
    readers.set(ref, version);
    this.files.set(file, readers);
    this.entries++;
  }

  notice(root: string) {
    if (this.notices >= 4 || !this.files.size) return "";
    const changes: [string, string[]][] = [];
    const current = versions(root);
    for (const [file, readers] of this.files) {
      const now = current(file);
      const affected: string[] = [];
      for (const [ref, version] of readers) if (version !== now) {
        readers.delete(ref);
        this.entries--;
        affected.push(ref);
      }
      if (!readers.size) this.files.delete(file);
      if (affected.length) changes.push([display(root, file), affected]);
    }
    if (!changes.length) return "";
    this.notices++;
    const sample = changes.slice(0, 4).map(([file, ids]) => [file, ids.slice(0, 3)]);
    const more = changes.length > 4 || changes.some(([, ids]) => ids.length > 3);
    return "Inputs changed after delegation. Review affected results if relevant (path, task_id or input_ref): " +
      JSON.stringify(sample) + (more ? " and others" : "");
  }
}
