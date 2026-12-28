import path from "node:path";
import { lstatSync } from "node:fs";
import { isInside, realResolve } from "../sandbox/paths.ts";
import { REDACTED, redactSecrets, sensitiveField } from "../util/redact.ts";
import type { Tool } from "../tools/types.ts";
import type { Message } from "./types.ts";

export interface Delegation {
  recover?: boolean;
  fresh?: boolean;
  task_id?: string;
  after?: string[];
  watch?: string[];
  scope?: string[];
  constraints?: string[];
  acceptance_criteria?: string[];
}

export function validateDelegation(input: Delegation): string | null {
  if (input.recover !== undefined && (!input.task_id || typeof input.recover !== "boolean")) return "recover requires a task_id and a boolean.";
  const validId = (s: string) => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(s);
  if (input.task_id !== undefined && !validId(input.task_id)) return "Invalid task_id. Use 1-40 letters, digits, - or _.";
  if (input.after !== undefined && (!input.task_id || !Array.isArray(input.after) || input.after.length > 8 ||
    !input.after.every(validId) || input.after.includes(input.task_id))) return "after requires a task_id and up to 8 other task IDs.";
  if (input.watch !== undefined && (!input.task_id || !Array.isArray(input.watch) || input.watch.length > 8 ||
    input.watch.some(p => typeof p !== "string" || p.length > 160 || !validPath(p) || /[\\/]$/.test(p)))) {
    return "watch requires a task_id and up to 8 relative file paths.";
  }
  for (const key of ["scope", "constraints", "acceptance_criteria"] as const) {
    const list = input[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > 12 || (key === "scope" && !list.length) ||
        list.some(s => typeof s !== "string" || !s.trim() || s.length > 320 || /[\0\r\n]/.test(s))) {
      return "Invalid " + key + ". Provide up to 12 nonempty single lines (320 characters each).";
    }
    if (key === "scope" && list.some(s => !validPath(s))) return "scope requires literal workspace-relative paths.";
  }
  return null;
}

function validPath(p: string) {
  return p.trim() === p && !/^[\\/]|[:*?"<>|\x00-\x1f]/.test(p) &&
    p.replace(/^\.[/\\]/, "").replace(/[/\\]$/, "").split(/[/\\]/).every(s => !!s && !/[. ]$/.test(s));
}

/** Explicit, literal checks only. Never interpret a free-form requirement as code. */
export type JsonCheck = { criterion: string; file: string; entries: [string, unknown][] };

function jsonChecks(criteria: string[], resolve: (relative: string) => string): JsonCheck[] {
  const written = new Set(criteria.flatMap(c => /^written:\s*(.+)$/.exec(c)?.slice(1) ?? []));
  return criteria.filter(c => c.startsWith("json:")).map(criterion => {
    const match = /^json:\s*(.+?\.json)\s+(\{.*\})$/i.exec(criterion);
    const invalid = Error('Use json:file.json {"field":100} with a matching written:file.json and non-sensitive scalar fields.');
    if (!match || !validPath(match[1]) || !written.has(match[1]) || criterion.includes(REDACTED)) throw invalid;
    let fields: Record<string, unknown>;
    try { fields = JSON.parse(match[2]); } catch { throw invalid; }
    const entries = Object.entries(fields);
    if (!entries.length || entries.some(([key, value]) => sensitiveField(key) ||
      (value !== null && typeof value === "object") ||
      (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))))) throw invalid;
    return { criterion, file: resolve(match[1]), entries };
  });
}

const requirement = /^(?:请)?(?:只读|不得|不允许|禁止|不能|不要|必须|务必|保持|保留|确保|只能|只修改|只允许|仅允许|仅修改|约束[：:]|must\b|never\b|do not\b|don't\b|preserve\b|keep\b|only\b|constraints?:|read[- ]only\b)/i;
const scopePrefix = /^(?:请)?(?:只能修改|只允许修改|只修改|仅允许修改|仅修改|只改|修改范围[：:]|only (?:edit|modify)|scope:)\s*/i;
const acceptancePrefix = /^(?:验收(?:标准|条件)?[：:]|acceptance(?: criteria)?:)/i;
const readOnlyRule = /^(?:请)?(?:只读(?:分析|检查)?|(?:先)?只看(?:看)?(?:代码)?|(?:先)?(?:别|禁止|不要|不得|不能|不允许)(?:改|修改|写入|动)(?:任何|任何项目)?(?:文件|代码)|do not (?:edit|modify) (?:any )?files|read[- ]only)(?:[。.,，]|$)/i;
const preference = /尽量(?:不要|别|不)(?:改|动|修改|碰)|最好(?:不要|别)(?:改|动|修改|碰)/;
// "Delegate to Agent, don't read it yourself" is a direction to the coordinator.
// Do not discard a general prohibition, a named path or a read-only rule.
const coordinatorOnly = /^请?不要自行(?:读取|操作文件|写入|修改文件)(?:[，,]\s*(?:只|简短|简要)?(?:报告|汇报|总结)(?:执行)?结果)?$/;

function clauses(line: string) {
  const parts: string[] = [];
  for (const sentence of line.split(/[。；;！]|(?<=[.!?？])\s+/)) {
    if (/[?？]$/.test(sentence.trim())) continue;
    const [head, ...rest] = sentence.split(/(?<=[，,])/);
    let current = head;
    for (const fragment of rest) {
      const next = fragment.trimStart();
      if (requirement.test(next) || scopePrefix.test(next) || acceptancePrefix.test(next) || readOnlyRule.test(next) || preference.test(next)) {
        parts.push(current.slice(0, -1));
        current = next;
      } else current += fragment;
    }
    parts.push(current);
  }
  return parts;
}

/** Only carry explicit requirements from the current user turn. Ignore fenced
 * examples, quoted lines and secrets. Never promote user text to system text. */
export function userRequirements(text: string): Delegation {
  const constraints: string[] = [], acceptance_criteria: string[] = [], scope: string[] = [];
  let fenced = false;
  let delegates = false;
  for (const line of redactSecrets(text).split(/\r?\n/)) {
    if (/^\s*(?:\x60{3}|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced || /^\s*>/.test(line)) continue;
    if (/(?:调用|委派|交给|安排)(?:一次|一个|多个)?\s*(?:子\s*)?Agent\b/i.test(line)) delegates = true;
    // Keep compound criteria together, e.g. "验收标准：数量为 4，计税方式不变".
    // Still recognise separate restrictions after a comma in the same sentence.
    for (const part of clauses(line)) {
      const clause = part.replace(/^\s*(?:[-*]|\d+[.)、])?\s*/, "").trim().replace(/(?<!\.)\.$/, "");
      if (!clause || clause.length > 320 || /\[REDACTED\]/i.test(clause)) continue;
      if (scopePrefix.test(clause)) {
        const paths = clause.replace(scopePrefix, "").split(/[、，,]/).map(part =>
          /^[\x60"']?([\w./\\-]+)[\x60"']?(?:\s*目录(?:下的文件)?)?$/.exec(part.trim())?.[1]);
        if (paths.every((p): p is string => !!p)) {
          scope.push(...paths);
          continue;
        }
        if (paths[0]) scope.push(paths[0]);
      }
      if (readOnlyRule.test(clause)) {
        if (!constraints.some(c => readOnlyRule.test(c))) constraints.unshift(clause);
        continue;
      }
      const criterion = acceptancePrefix.test(clause) || /(?:测试|用例).{0,10}(?:通过|成功)|tests? must pass/i.test(clause);
      const target = criterion ? acceptance_criteria : requirement.test(clause) || preference.test(clause) ? constraints : undefined;
      if (target && target.length < 13 && !target.includes(clause)) target.push(clause);
    }
  }
  return { scope: scope.length ? [...new Set(scope)] : undefined,
    constraints: constraints.filter(c => !delegates || !coordinatorOnly.test(c)), acceptance_criteria };
}

// The newest genuine user message survives normal compaction. Its snapshot is the
// entire state, including resets. No replay of prompts, tool results or summaries.
export function savedRequirements(messages: Message[]): Delegation {
  const latest = messages.findLast(m => m.role === "user" && !m.isMeta &&
    m.content.some(b => b.type === "text" || b.type === "image") && !m.content.some(b => b.type === "tool_result"));
  return latest?.delegationRules ?? {};
}

export function nextRequirements(previous: Delegation, text: string) {
  let body = text.trim();
  // Only explicit, leading user directives can release a restriction.
  const reset = /^(?:新任务|开始新任务|切换任务|清空委派约束|new task|another task)(?:[：:。\n]|$)\s*/i;
  const prior = reset.test(body) ? {} : previous;
  body = body.replace(reset, "");
  const once = /^(?:仅本轮|仅限本轮|本轮临时|this turn only)(?:[：:，,\s]|$)\s*/i;
  const temporary = once.test(body);
  body = body.replace(once, "");
  let scope = prior.scope;
  let constraints = prior.constraints ?? [];
  let criteria = prior.acceptance_criteria ?? [];
  const control = /^(解除只读(?:限制|模式)?|取消只读(?:限制|模式)?|取消修改范围限制|(?:取消|撤销)约束[：:][^。；;\r\n？?]+|清空验收条件)(?:[。；;\r\n]|$)\s*/;
  for (let match; (match = control.exec(body)); body = body.slice(match[0].length)) {
    const cmd = match[1].trim();
    if (cmd === "取消修改范围限制") scope = undefined;
    else if (cmd === "清空验收条件") criteria = [];
    else if (/^(取消|撤销)约束/.test(cmd)) constraints = constraints.filter(c => c !== cmd.slice(5).trim());
    else constraints = constraints.filter(c => !readOnlyRule.test(c));
  }
  const current = userRequirements(body);
  // Keep the 13th entry as an overflow signal. validateDelegation refuses an
  // oversized set rather than silently dropping a restriction.
  const merge = (a: string[], b: string[] = []) => [...new Set([...a, ...b])].slice(0, 13);
  const active: Delegation = {
    scope: current.scope ?? scope,
    constraints: merge(constraints, current.constraints),
    acceptance_criteria: merge(criteria, current.acceptance_criteria),
  };
  const saved = temporary ? prior : { ...active, constraints: active.constraints?.filter(c => !preference.test(c)) };
  return { active, saved: saved.scope || saved.constraints?.length || saved.acceptance_criteria?.length ? saved : undefined };
}

// Reject links (including dangling links) in any existing component. Both
// lexical and resolved containment must hold, even after an approval delay.
function plainPath(root: string, absolute: string) {
  if (!isInside(root, absolute) || !isInside(root, realResolve(absolute))) return false;
  let current = root;
  for (const part of path.relative(root, absolute).split(path.sep)) {
    current = path.join(current, part);
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  return true;
}

export function delegation(root: string, prompt: string, opts: Delegation, user: Delegation = {}) {
  const error = validateDelegation(opts) ?? validateDelegation(user);
  if (error) throw Error(error);
  const resolve = (p: string) => path.resolve(root, p.replaceAll("\\", "/"));
  const roots = (opts.scope ?? user.scope ?? []).map(resolve);
  const required = user.scope?.map(resolve);
  if (roots.some(p => !plainPath(root, p) || (required && !required.some(r => isInside(r, p))))) {
    throw Error("Delegated scope is outside the user-authorized paths or contains a link.");
  }
  const scope = roots.map(p => path.relative(root, p).split(path.sep).join("/"));
  const watch = [...new Set((opts.watch ?? []).map(resolve))];
  for (const file of watch) {
    if (!roots.some(r => path.relative(r, file) === "") || !plainPath(root, file)) {
      throw Error("Each watched file must be explicitly listed in scope.");
    }
    try {
      if (!lstatSync(file).isFile()) throw Error("Watch only regular files.");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  const clean = (items: string[]) => [...new Set(items.map(s => redactSecrets(s.trim())))];
  const constraints = clean([...(user.constraints ?? []), ...(opts.constraints ?? [])]);
  const criteria = clean([...(user.acceptance_criteria ?? []), ...(opts.acceptance_criteria ?? [])]);
  const checks = jsonChecks(criteria, resolve);
  const readOnly = constraints.some(s => readOnlyRule.test(s));
  // Only literal paths are enforceable. Business concepts ("不要修改数据库结构")
  // and preferences remain review items, never interpreted as arbitrary paths.
  const protectedPaths: string[] = [];
  for (const rule of constraints) {
    const m = /^(?:请)?(?:禁止修改|不要修改|不得修改|不能修改|不允许修改|do not (?:edit|modify) )\s*[`"']?([\w./\\-]+)[`"']?(?:\s*目录)?$/i.exec(rule);
    if (!m || !validPath(m[1])) continue;
    const target = resolve(m[1]);
    if (!plainPath(root, target)) throw Error("Protected path contains a link or is outside the workspace.");
    protectedPaths.push(target);
  }
  const writeError = (file: string) => protectedPaths.some(p => isInside(p, file) || isInside(file, p))
    ? "User protected this path from edits." : undefined;
  const within = (absolute: string) => (!roots.length || roots.some(r => isInside(r, absolute))) && plainPath(root, absolute);
  for (const criterion of criteria) {
    const written = /^written:\s*(.+)$/.exec(criterion);
    if (!written) continue;
    const file = resolve(written[1]);
    if (readOnly || writeError(file) || (roots.length && !within(file)) || watch.some(p => !path.relative(p, file))) {
      throw Error("Required write conflicts with a read-only file or delegated scope.");
    }
  }
  const context = [
    scope.length && "Allowed paths (workspace relative, built-in file tools only): " + JSON.stringify(scope),
    watch.length && "Use Read on these read-only files before editing or finishing: " + JSON.stringify(opts.watch) +
      ". If they change, re-read and update each prior output, or report BLOCKED for parent review.",
    opts.after?.length && "Completed prerequisites: " + JSON.stringify(opts.after),
    opts.task_id && "If blocked, finish with BLOCKED: and the reason. Do not wait or poll.",
    constraints.length && "Constraints: " + JSON.stringify(constraints),
    criteria.length && "Acceptance criteria: " + JSON.stringify(criteria),
  ].filter(Boolean).join("\n");
  return {
    prompt: redactSecrets(context ? prompt + "\n\n" + context + "\nReport actual evidence and anything left unverified." : prompt),
    criteria, constraints, scope, watch, checks,
    within: roots.length || protectedPaths.length ? within : undefined,
    writeError,
    tools(tools: Tool[]) {
      if (!roots.length && !readOnly && !protectedPaths.length) return tools;
      return tools.filter(t => ["Read", "Grep", "Glob", "TodoWrite"].includes(t.name) ||
        (!readOnly && ["Write", "Edit"].includes(t.name)));
    },
  };
}
