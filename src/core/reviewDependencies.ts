/** 跨文件补证仅认可显式选中的、由候选直接导入的独立纯函数。 */
import { createRequire } from "node:module";
import path from "node:path";
import type ts from "typescript";
import type { ReviewFile } from "./conflictReview.ts";

export interface ReviewSource { path: string; candidate: string }
export interface MovedFunction {
  side: "ours" | "theirs";
  source: string;
  declaration: string;
  implementation: string;
  original: string[];
}

const require = createRequire(import.meta.url);

export function movedFunctions(file: ReviewFile, sources: ReviewSource[]): MovedFunction[] {
  if (!sources.length || !/\.[cm]?[jt]s$/i.test(file.path)) return [];
  try {
    const t: typeof ts = require("typescript");
    const parse = (name: string, text: string) => {
      const src = t.createSourceFile(name, text, t.ScriptTarget.Latest, true);
      if ((src as ts.SourceFile & { parseDiagnostics: readonly unknown[] }).parseDiagnostics.length) throw new Error("parse");
      return src;
    };
    const target = parse(file.path, file.candidate);
    const result: MovedFunction[] = [];
    const printer = t.createPrinter({ removeComments: true });
    const print = (n: ts.Node) => printer.printNode(t.EmitHint.Unspecified, n, n.getSourceFile());
    const functions = (src: ts.SourceFile) => src.statements.filter(t.isFunctionDeclaration);
    const parents = { ours: parse(file.path, file.ours), theirs: parse(file.path, file.theirs) };
    for (const statement of target.statements) {
      if (!t.isImportDeclaration(statement) || !t.isStringLiteral(statement.moduleSpecifier)) continue;
      const spec = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (!/^\.{1,2}\//.test(spec) || !clause || clause.name || clause.isTypeOnly || !clause.namedBindings ||
          !t.isNamedImports(clause.namedBindings) || clause.namedBindings.elements.length !== 1) continue;
      const binding = clause.namedBindings.elements[0];
      if (binding.propertyName || binding.isTypeOnly || statement.getText().includes("\n")) continue;
      const name = binding.name.text;
      const source = sources.find(s => s.path === path.posix.join(path.posix.dirname(file.path), spec));
      if (!source || !/\.[cm]?[jt]s$/i.test(source.path)) continue;
      const module = parse(source.path, source.candidate);
      const fn = module.statements[0];
      if (module.statements.length !== 1 || !t.isFunctionDeclaration(fn) || fn.name?.text !== name ||
          fn.modifiers?.length !== 1 || fn.modifiers[0].kind !== t.SyntaxKind.ExportKeyword ||
          fn.asteriskToken || !fn.body || fn.body.statements.length !== 1) continue;
      const ret = fn.body.statements[0];
      if (!t.isReturnStatement(ret) || !ret.expression || ret.getText().includes("\n") ||
          fn.parameters.some(p => !t.isIdentifier(p.name) || p.initializer || p.dotDotDotToken)) continue;
      const params = new Set(fn.parameters.map(p => p.name.getText()));
      // 不接受需要闭包、外部模块、属性查找或二次调用才能解释的迁移。
      function pure(n: ts.Expression): boolean {
        if (t.isIdentifier(n)) return params.has(n.text);
        if (t.isParenthesizedExpression(n)) return pure(n.expression);
        if (t.isBinaryExpression(n)) return /^(?:[+*/%<>-]|===|!==|>=|<=|&&|\|\|)$/.test(n.operatorToken.getText()) &&
          pure(n.left) && pure(n.right);
        if (t.isConditionalExpression(n)) return pure(n.condition) && pure(n.whenTrue) && pure(n.whenFalse);
        return t.isStringLiteral(n) || t.isNumericLiteral(n) ||
          [t.SyntaxKind.TrueKeyword, t.SyntaxKind.FalseKeyword, t.SyntaxKind.NullKeyword].includes(n.kind);
      }
      if (!pure(ret.expression)) continue;
      // 只接受一个未改写的顶层调用者。排除重名、遮蔽、死分支或改写传参。
      const uses: ts.Identifier[] = [];
      function visit(n: ts.Node) {
        if (t.isIdentifier(n) && n.text === name) uses.push(n);
        n.forEachChild(visit);
      }
      visit(target);
      if (uses.length !== 2) continue;
      const use = uses.find(n => n !== binding.name);
      if (!use || !t.isCallExpression(use.parent) || use.parent.expression !== use) continue;
      const call = use.parent;
      if (!t.isReturnStatement(call.parent) || call.parent.expression !== call || !t.isBlock(call.parent.parent) ||
          call.parent.parent.statements.length !== 1) continue;
      const caller = call.parent.parent.parent;
      if (!t.isFunctionDeclaration(caller) || caller.parent !== target || !caller.name) continue;
      const definition = print(fn).replace(/^export /, "");
      const declaration = statement.getText().trim();
      const implementation = ret.getText().trim();
      if (!source.candidate.split("\n").some(line => line.trim() === implementation) ||
          !file.candidate.split("\n").some(line => line.trim() === declaration)) continue;
      for (const side of ["ours", "theirs"] as const) {
        const fns = functions(parents[side]);
        const locals = fns.filter(f => f.name?.text === name);
        if (locals.length !== 1 || print(locals[0]) !== definition || !fns.some(f => print(f) === print(caller))) continue;
        const original = locals[0].getText().split("\n").map(l => l.trim());
        const all = file[side].split("\n").map(l => l.trim());
        if (!original.every(l => !/\w/.test(l) || (all.includes(l) && all.indexOf(l) === all.lastIndexOf(l)))) continue;
        const shared = [file.base ?? "", side === "ours" ? file.theirs : file.ours]
          .flatMap(text => text.split("\n").map(line => line.trim()));
        if (shared.includes(implementation)) continue;
        result.push({ side, source: source.path, declaration, implementation, original });
      }
    }
    return result;
  } catch {
    return [];
  }
}
