/** Collect property reads with a known object type, a literal GET URL, or a weak naming hint. */
import type ts from "typescript";

type Route = { file: string; line: number; fields: Set<string> };
type Read = { file: string; line: number; field: string; guarded: boolean; source?: string; present?: boolean };

export function inspectFields(t: typeof ts, checker: ts.TypeChecker, files: readonly ts.SourceFile[]) {
  const routes = new Map<string, Route | null>();
  const reads = new Map<string, Read>();
  const urlOf = (n?: ts.Node) => n && t.isStringLiteralLike(n) && /^\/[a-zA-Z0-9_./-]*$/.test(n.text) ? n.text : undefined;
  function unwrap(expr: ts.Expression, depth = 0): ts.Expression | undefined {
    if (depth > 8) return;
    if (t.isAwaitExpression(expr) || t.isParenthesizedExpression(expr) || t.isAsExpression(expr)) {
      return unwrap(expr.expression, depth + 1);
    }
    if (!t.isIdentifier(expr)) return expr;
    const decl = checker.getSymbolAtLocation(expr)?.valueDeclaration;
    if (decl && t.isVariableDeclaration(decl) && t.isIdentifier(decl.name) && decl.initializer &&
        t.isVariableDeclarationList(decl.parent) && decl.parent.flags & t.NodeFlags.Const) {
      return unwrap(decl.initializer, depth + 1);
    }
  }
  function responseURL(expr: ts.Expression) {
    const call = unwrap(expr);
    if (!call || !t.isCallExpression(call) || !t.isPropertyAccessExpression(call.expression) ||
        call.expression.name.text !== "json" || call.arguments.length) return;
    const fetch = unwrap(call.expression.expression);
    if (fetch && t.isCallExpression(fetch) && t.isIdentifier(fetch.expression) && fetch.expression.text === "fetch" &&
        !checker.getSymbolAtLocation(fetch.expression)?.valueDeclaration && fetch.arguments.length === 1) return urlOf(fetch.arguments[0]);
  }
  function location(n: ts.Node) {
    const file = n.getSourceFile();
    return { file: file.fileName.slice(1), line: file.getLineAndCharacterOfPosition(n.getStart()).line + 1 };
  }
  function route(call: ts.CallExpression) {
    const url = urlOf(call.arguments[0]);
    const handler = call.arguments.at(-1);
    if (!url || !handler || !(t.isArrowFunction(handler) || t.isFunctionExpression(handler))) return;
    const res = handler.parameters[1]?.name;
    if (!res || !t.isIdentifier(res)) return;
    const binding = checker.getSymbolAtLocation(res);
    if (!binding) return;
    let result: Route | null = null;
    let uses = 0;
    function visit(n: ts.Node) {
      if (t.isIdentifier(n) && n !== res && checker.getSymbolAtLocation(n) === binding) {
        uses++;
        const prop = n.parent, invoke = prop.parent;
        if (!t.isPropertyAccessExpression(prop) || prop.name.text !== "json" || !t.isCallExpression(invoke)) return;
        const obj = invoke.arguments[0];
        if (!obj || !t.isObjectLiteralExpression(obj)) return;
        const fields = new Set<string>();
        for (const p of obj.properties) {
          if (!(t.isPropertyAssignment(p) || t.isShorthandPropertyAssignment(p)) ||
              !(t.isIdentifier(p.name) || t.isStringLiteral(p.name))) return;
          fields.add(p.name.text);
        }
        result = { ...location(obj), fields };
      }
      t.forEachChild(n, visit);
    }
    visit(handler.body);
    // Ambiguous handlers, spreads, conditional responses or duplicate paths cannot prove absence.
    routes.set(url, uses === 1 && !routes.has(url) ? result : null);
  }
  function record(expr: ts.Expression, n: ts.Node, field: string, guarded: boolean) {
    if (!/^[\w$]{1,80}$/.test(field)) return;
    const site = location(n);
    const key = JSON.stringify([site.file, n.getStart(), field]);
    const url = responseURL(expr);
    if (url) {
      reads.set(key, { ...site, field, guarded, source: url });
      return;
    }
    // In .js, checkJs accepts extra properties on inferred object literals.
    // Require actual declarations in a second module before asserting a field disappeared.
    const type = checker.getTypeAtLocation(expr);
    if (type.flags & t.TypeFlags.Object && !type.getStringIndexType()) {
      const member = type.getProperty(field);
      const declaration = (member ?? type.getSymbol())?.declarations?.[0];
      if (declaration) {
        const source = declaration.getSourceFile().fileName.slice(1);
        if (source !== site.file && (member || t.isObjectLiteralExpression(declaration))) {
          reads.set(key, { ...site, field, guarded, source, present: !!member });
        }
      }
    } else if (t.isIdentifier(expr) && type.flags & t.TypeFlags.Any &&
        checker.getSymbolAtLocation(expr)?.declarations?.some(t.isParameter)) {
      // No data flow is proven between getUser() and showUser(user). Only advise.
      reads.set(key, { ...site, field, guarded: true, source: "?" + expr.text });
    }
  }
  function visit(n: ts.Node) {
    if (t.isCallExpression(n) && t.isPropertyAccessExpression(n.expression) && n.expression.name.text === "get") route(n);
    if (t.isReturnStatement(n) && n.expression && t.isObjectLiteralExpression(n.expression) &&
        t.isBlock(n.parent) && t.isFunctionDeclaration(n.parent.parent)) {
      const name = n.parent.parent.name?.text;
      if (name && /^get[A-Z]\w*$/.test(name)) {
        const key = "?" + name[3].toLowerCase() + name.slice(4);
        const props = n.expression.properties;
        const fields = new Set(props.map(p => p.name && t.isIdentifier(p.name) ? p.name.text : ""));
        routes.set(key, routes.has(key) || fields.has("") ? null : { ...location(n), fields });
      }
    }
    if (t.isVariableDeclaration(n) && t.isObjectBindingPattern(n.name) && n.initializer) {
      for (const element of n.name.elements) {
        const prop = element.propertyName ?? element.name;
        if (!element.dotDotDotToken && t.isIdentifier(prop)) record(n.initializer, prop, prop.text, !!element.initializer);
      }
    }
    if (t.isPropertyAccessExpression(n) || t.isElementAccessExpression(n)) {
      const field = t.isPropertyAccessExpression(n) ? n.name.text :
        t.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined;
      if (field) {
        const p = n.parent;
        if (!(t.isBinaryExpression(p) && p.left === n && p.operatorToken.kind === t.SyntaxKind.EqualsToken)) {
          const guarded = !!n.questionDotToken || t.isConditionalExpression(p) || t.isIfStatement(p) ||
            (t.isBinaryExpression(p) && [t.SyntaxKind.QuestionQuestionToken,t.SyntaxKind.BarBarToken,
              t.SyntaxKind.AmpersandAmpersandToken].includes(p.operatorToken.kind));
          record(n.expression, n, field, guarded);
        }
      }
    }
    t.forEachChild(n, visit);
  }
  for (const file of files) visit(file);
  return { routes, reads };
}
