import path from "node:path";
import { createRequire } from "node:module";
import type ts from "typescript";
import { isInside } from "../sandbox/paths.ts";
import { protectedRead } from "../sandbox/readPolicy.ts";
import type { ToolResult } from "../tools/types.ts";
import { REDACTED, redactSecrets } from "../util/redact.ts";
import type { DelegationReport } from "./delegationReport.ts";
import { scriptKey } from "./reviewCache.ts";

type Current = (file: string) => string | undefined;
type Snapshot = {
  file: string; version: string; text: string; fields?: Record<string, unknown>; syntax?: string;
  imports?: { target: string; used: boolean }[]; nodeTest?: boolean;
};
type Pair = { input: Snapshot; output: Snapshot; copied: string[]; changed?: boolean };
const script = /\.[cm]?[jt]sx?$/i;
const json = /\.json$/i;
const MAX_TEXT = 16_000;

// Only the complete, numbered output of a successful, untruncated Read.
// No implicit disk reads, grep excerpts, model summaries or hook messages.
export function fullRead(result: ToolResult, input: Record<string, unknown>) {
  const meta = result.metadata;
  if (result.isError || meta?.truncated || meta?.resultRef || meta?.next ||
      (input.offset ?? 1) !== 1 || (input.column ?? 1) !== 1 ||
      !Array.isArray(meta?.observations) || meta.observations.length !== 1) return;
  const { path: file, version } = meta.observations[0];
  const lines = result.content.split("\n");
  if (!lines.shift()?.startsWith("<file ") || lines.pop() !== "</file>" || lines.length !== meta.lines) return;
  for (let i = 0; i < lines.length; i++) {
    const prefix = String(i + 1) + "\t";
    if (!lines[i].startsWith(prefix)) return;
    lines[i] = lines[i].slice(prefix.length);
  }
  return { file, version, text: lines.join("\n") };
}

function snapshot(root: string, file: string, version: string, text: string): Snapshot | undefined {
  if ((!json.test(file) && !script.test(file)) || !isInside(root, file) || text.length > MAX_TEXT ||
      protectedRead(file, file) || text.includes(REDACTED) || redactSecrets(text) !== text) return;
  text = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!json.test(file)) return { file, version, text };
  try {
    const fields = JSON.parse(text);
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) return;
    return { file, version, text, fields };
  } catch { return; }
}

function equal(a: Snapshot, b: Snapshot) {
  if (a.text === b.text) return true;
  if (a.fields && b.fields) {
    // Preserve literal spellings and duplicate keys. Ignore whitespace outside strings only.
    const compact = (text: string) => text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, s => s.startsWith('"') ? s : "");
    return compact(a.text) === compact(b.text);
  }
  return (a.syntax ??= scriptKey(a.file, a.text)) === (b.syntax ??= scriptKey(b.file, b.text));
}

// Parse only likely candidates. Comments, strings and unrelated packages are
// not import edges. Missing optional TypeScript leaves the ordinary reminder.
function references(source: Snapshot, file: string, requireUse = false) {
  if (!script.test(source.file) || !source.text.includes(path.parse(file).name)) return false;
  if (!source.imports) {
    source.imports = [];
    try {
      const t: typeof ts = createRequire(import.meta.url)("typescript");
      const tree = t.createSourceFile(source.file, source.text, t.ScriptTarget.Latest, true);
      const imports: { target: string; bindings: string[]; inline: boolean }[] = [];
      const names = new Map<string, number>();
      const bind = (name: ts.BindingName): string[] => t.isIdentifier(name) ? [name.text] :
        name.elements.flatMap(e => t.isBindingElement(e) ? bind(e.name) : []);
      const walk = (node: ts.Node) => {
        if (t.isIdentifier(node)) names.set(node.text, (names.get(node.text) ?? 0) + 1);
        const spec = t.isImportDeclaration(node) || t.isExportDeclaration(node) ? node.moduleSpecifier :
          t.isCallExpression(node) && (node.expression.kind === t.SyntaxKind.ImportKeyword ||
            (t.isIdentifier(node.expression) && node.expression.text === "require")) ? node.arguments[0] : undefined;
        if (spec && t.isStringLiteral(spec)) {
          if (spec.text === "node:test") source.nodeTest = true;
          if (/^\.\.?\//.test(spec.text)) {
            const bindings: string[] = [];
            const clause = t.isImportDeclaration(node) ? node.importClause : undefined;
            if (clause?.name) bindings.push(clause.name.text);
            if (clause?.namedBindings) {
              const named = clause.namedBindings;
              if (t.isNamespaceImport(named)) bindings.push(named.name.text);
              else bindings.push(...named.elements.map(e => e.name.text));
            }
            const assigned = t.isVariableDeclaration(node.parent);
            if (assigned) bindings.push(...bind(node.parent.name));
            imports.push({ target: path.resolve(path.dirname(source.file), spec.text), bindings,
              inline: t.isCallExpression(node) && !assigned && !t.isExpressionStatement(node.parent) });
          }
        }
        t.forEachChild(node, walk);
      };
      walk(tree);
      // A bare require or unused binding is not evidence that a test exercised
      // the product. This is a syntactic filter, not a coverage measurement.
      source.imports = imports.map(({ target, bindings, inline }) => ({
        target, used: inline || bindings.some(name => (names.get(name) ?? 0) > 1),
      }));
    } catch { return false; }
  }
  return source.imports.some(({ target, used }) => (!requireUse || used) && (!path.relative(target, file) ||
    !path.relative(target, file.replace(script, "")) ||
    (/\.tsx?$/i.test(file) && !path.relative(target, file.replace(/\.tsx?$/i, ".js")))));
}

// Require an observed link to an actual output. Reading a config or a README
// while exploring the repository is not by itself a high risk dependency.
function linked(input: Snapshot, output: Snapshot): Pair | undefined {
  if (input.file === output.file) return;
  if (input.fields && output.fields) {
    const copied = Object.keys(input.fields).filter(k => {
      const value = input.fields![k];
      return Object.hasOwn(output.fields!, k) && value !== null && typeof value !== "object" &&
        Object.is(value, output.fields![k]);
    });
    const specific = copied.filter(k => !/^(?:id|name|version|type|enabled|description)$/i.test(k));
    if (specific.length >= 2 || specific.some(k => /^(?:number|string)$/.test(typeof input.fields![k]))) {
      return { input, output, copied };
    }
  }
  if (references(output, input.file)) return { input, output, copied: [] };
}

/** One delegate's observed input versions at the time of each atomic write. */
export class InputEvidence {
  readonly reads = new Map<string, Snapshot>();
  private first = new Map<string, Snapshot>();
  readonly outputs = new Map<string, Pair[]>();
  readonly written = new Map<string, Snapshot>();

  observe(root: string, file: string, version: string, text: string, write: boolean) {
    const value = snapshot(root, file, version, text);
    if (!value) return;
    if (!write) {
      if (this.reads.size < 32 || this.reads.has(file)) {
        if (!this.first.has(file)) this.first.set(file, value);
        this.reads.set(file, value);
      }
      return;
    }
    if (this.outputs.size >= 32 && !this.outputs.has(file)) return;
    const pairs = this.outputs.get(file) ?? [];
    for (const read of this.reads.values()) {
      if (pairs.some(p => p.input.file === read.file)) continue;
      // A later Read does not prove the model actually used the new values.
      const initial = this.first.get(read.file);
      const pair = linked(read, value);
      if (initial?.fields && initial !== read && value.fields) {
        const previous = linked(initial, value);
        if (previous && previous.copied.some(k => !pair?.copied.includes(k))) pairs.push(previous);
      }
      if (pair) pairs.push(pair);
    }
    this.outputs.set(file, pairs);
    this.written.set(file, value);
    this.reads.delete(file);
    this.first.delete(file);
  }
}

/** One user turn. Only host observations can resolve a pending review.
 * File identity is rechecked at every decision, even after a successful fix. */
export class CompletionReview {
  private pairs: Pair[] = [];
  private reads = new Map<string, Snapshot>();
  private tests = new Map<Pair, { input: string; output: string; test: Snapshot }>();
  private corrections = 0;
  private prompted = "";

  get active() { return this.pairs.length > 0; }

  register(evidence: InputEvidence, current: Current, report: DelegationReport) {
    let required = 0;
    for (const pairs of evidence.outputs.values()) for (const pair of pairs) {
      if (this.pairs.length >= 128) {
        report.acceptance = "review";
        report.omitted = (report.omitted ?? 0) + 1;
        continue;
      }
      this.pairs.push(pair);
      const read = evidence.reads.get(pair.input.file);
      if (read && current(read.file) === read.version) this.reads.set(read.file, read);
      const last = evidence.written.get(pair.output.file);
      if (last && current(last.file) === last.version) this.reads.set(last.file, last);
      if (this.unresolved(pair, current)) required++;
    }
    if (required) {
      report.required_reviews = required;
      report.acceptance = "review";
    }
  }

  observe(root: string, file: string, version: string, text: string) {
    if (!this.active || !(this.pairs.some(p => p.input.file === file || p.output.file === file) ||
      (this.reads.size < 288 && /\.(?:test|spec)\.[cm]?[jt]s$/i.test(file)))) return;
    const value = snapshot(root, file, version, text);
    if (value) this.reads.set(file, value);
  }

  private unresolved(pair: Pair, current: Current) {
    const { input, output, copied } = pair;
    const version = current(input.file);
    if (version !== input.version) pair.changed = true;
    if (!pair.changed) return false;
    const fresh = this.reads.get(input.file);
    if (!fresh || version !== fresh.version) return true;
    const actual = current(output.file);
    // A -> B -> A is safe only with the original product, or with fresh
    // evidence. Otherwise a product repaired against B could slip through.
    if (actual === output.version && !copied.length && equal(input, fresh)) return false;
    const product = this.reads.get(output.file);
    if (!product || product.version !== actual) return true;
    if (copied.length) {
      if (!fresh.fields || !product.fields) return true;
      for (const field of copied) {
        if (Object.hasOwn(fresh.fields, field) !== Object.hasOwn(product.fields, field) ||
            !Object.is(fresh.fields[field], product.fields[field])) return true;
      }
      return false;
    }
    const test = this.tests.get(pair);
    return !(test && test.input === version && test.output === actual && current(test.test.file) === test.test.version);
  }

  // A successful command by itself proves nothing about the affected code.
  // Require a versioned, observed test that imports the actual output.
  startTest(command: string, cwd: string, current: Current) {
    const arg = /^node --test (?:--test-isolation=none )?([\w./-]+\.(?:test|spec)\.[cm]?[jt]s)$/.exec(command.trim())?.[1];
    if (!arg) return;
    const test = this.reads.get(path.resolve(cwd, arg));
    if (!test || current(test.file) !== test.version) return;
    const running = new Map<Pair, { input: string; output: string; test: Snapshot }>();
    for (const pair of this.pairs) {
      if (pair.copied.length || !references(test, pair.output.file, true) || !test.nodeTest) continue;
      this.tests.delete(pair);
      const a = current(pair.input.file), b = current(pair.output.file);
      if (a && b && this.reads.get(pair.input.file)?.version === a && this.reads.get(pair.output.file)?.version === b) {
        running.set(pair, { input: a, output: b, test });
      }
    }
    return (result: ToolResult) => {
      if (result.isError || result.metadata?.exitCode !== 0 || result.metadata.jobId || result.metadata.outcomeUnknown) return;
      const stdout = result.content.split("[stderr]\n", 1)[0].replace(/\x1b\[[0-9;]*m/g, "");
      if (!/^(?:ℹ|#) pass [1-9]\d*\s*$/m.test(stdout) || !/^(?:ℹ|#) fail 0\s*$/m.test(stdout) ||
          !/^(?:ℹ|#) cancelled 0\s*$/m.test(stdout)) return;
      for (const [pair, versions] of running) this.tests.set(pair, versions);
    };
  }

  pending(current: Current, display: (file: string) => string) {
    // One synchronous pass only. Never reuse file metadata across awaits.
    const checked = new Map<string, string | undefined>();
    const risk = this.pairs.filter(p => this.unresolved(p, file => {
      if (!checked.has(file)) checked.set(file, current(file));
      return checked.get(file);
    }));
    if (!risk.length) return "";
    const paths = risk.slice(0, 4).map(p => [display(p.input.file), display(p.output.file)]);
    return "依赖变更待复核（输入、产物）" + JSON.stringify(paths) +
      (risk.length > 4 ? " 等。" : "。") +
      "用 Read 重读输入和产物，修正过期值。" +
      (risk.some(p => !p.copied.length) ? "若导入的代码有实质变化，读取或编写直接导入产物的 node:test 测试文件（如 cart.test.js），在前台运行 node --test --test-isolation=none <文件>。" : "") +
      "无法验证时说明阻塞原因。";
  }

  prompt(message: string) {
    if (this.prompted === message) return "";
    this.prompted = message;
    return message;
  }

  retry() {
    this.prompted = "";
    return this.corrections++ < 1;
  }
}
