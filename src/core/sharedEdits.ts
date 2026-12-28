import { createRequire } from "node:module";
import type ts from "typescript";

const require = createRequire(import.meta.url);
const key = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;
type Entry = { version: string; names: Set<string>; added: Map<string, symbol> };

// A narrow deletion check, not a claim of behavioral equivalence. Ignore
// comments, local helpers, overload signatures and empty implementations.
function implementations(file: string, text: string) {
  if (text.length > 128_000) return;
  const names = new Set<string>();
  if (!text) return names;
  try {
    const t: typeof ts = require("typescript");
    const src = t.createSourceFile(file, text, t.ScriptTarget.Latest);
    if ((src as ts.SourceFile & { parseDiagnostics: readonly unknown[] }).parseDiagnostics.length) return;
    const add = (name: string, body?: ts.ConciseBody) => {
      if (body && (!t.isBlock(body) || body.statements.some(s => !t.isEmptyStatement(s)))) names.add(name);
    };
    const assigned = (name: string, init?: ts.Expression) => {
      if (init && (t.isArrowFunction(init) || t.isFunctionExpression(init))) add(name, init.body);
      if (init && t.isObjectLiteralExpression(init)) for (const prop of init.properties) {
        if (!prop.name || !(t.isIdentifier(prop.name) || t.isStringLiteral(prop.name))) continue;
        const id = name + "." + prop.name.text;
        if (t.isMethodDeclaration(prop)) add(id, prop.body);
        if (t.isPropertyAssignment(prop) && (t.isArrowFunction(prop.initializer) || t.isFunctionExpression(prop.initializer))) {
          add(id, prop.initializer.body);
        }
      }
    };
    for (const node of src.statements) {
      if (t.isFunctionDeclaration(node) && node.name) add(node.name.text, node.body);
      if (t.isVariableStatement(node)) for (const d of node.declarationList.declarations) {
        if (t.isIdentifier(d.name)) assigned(d.name.text, d.initializer);
      }
      if (t.isClassDeclaration(node) && node.name) for (const member of node.members) {
        if (!(t.isMethodDeclaration(member) || t.isPropertyDeclaration(member)) ||
            !(t.isIdentifier(member.name) || t.isStringLiteral(member.name))) continue;
        const prefix = member.modifiers?.some(m => m.kind === t.SyntaxKind.StaticKeyword) ? "." : "#";
        const id = node.name.text + prefix + member.name.text;
        if (t.isMethodDeclaration(member)) add(id, member.body);
        else assigned(id, member.initializer);
      }
      if (t.isExpressionStatement(node) && t.isBinaryExpression(node.expression) &&
          node.expression.operatorToken.kind === t.SyntaxKind.EqualsToken) {
        const target = node.expression.left.getText(src);
        if (/^(?:module\.)?exports(?:\.\w+)?$/.test(target)) assigned(target, node.expression.right);
      }
    }
    return names;
  } catch { return; } // optional compiler
}

/** One user turn. Only the child that introduced a callable can remove it.
 * Parent edits and external replacements invalidate the recorded version. */
export class SharedEdits {
  private files = new Map<string, Entry>();

  writer() {
    const owner = Symbol();
    return {
      check: (file: string, version: string | null, text: string) => {
        const entry = this.files.get(key(file));
        if (!entry || entry.version !== version || ![...entry.added.values()].some(id => id !== owner)) return;
        const next = implementations(file, text);
        for (const [name, id] of entry.added) if (id !== owner && !next?.has(name)) {
          return "Blocked: cannot confirm preservation of a function or method added by another agent. " +
            "Read the file, preserve existing implementations and apply a focused edit. Ask the parent to coordinate intentional removals.";
        }
      },
      commit: (file: string, prior: string | null, version: string, before: string | null | undefined, text: string) => {
        if (!/\.[cm]?[jt]sx?$/i.test(file)) return;
        const path = key(file);
        if (this.files.size >= 64 && !this.files.has(path)) return;
        const entry = this.files.get(path);
        const previous = entry?.version === prior ? entry : undefined;
        const added = previous?.added ?? new Map<string, symbol>();
        const old = previous?.names ?? (prior === null ? new Set<string>() : before != null && implementations(file, before));
        const next = implementations(file, text);
        if (next && old) {
          for (const name of added.keys()) if (!next.has(name)) added.delete(name);
          for (const name of next) if (!old.has(name)) added.set(name, owner);
        }
        if (added.size && next) this.files.set(path, { version, names: next, added });
        else this.files.delete(path);
      },
    };
  }
}
