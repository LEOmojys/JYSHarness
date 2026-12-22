/** 用语法节点补充缺失的逐行证据。解析器只读源码，不加载项目配置或执行待审文件。 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import type ts from "typescript";
import type { ReviewFile } from "./conflictReview.ts";

type Anchor = [line: number, key: string, node?: string];
type Side = "ours" | "theirs";
type Evidence = Record<Side, { original: Set<string>; candidate: Set<string>; nodes: Set<string>; preserved?: boolean }>;

const require = createRequire(import.meta.url);

interface NamedNode { line: number; tree: unknown }
type NamedNodes = Map<string, NamedNode | null>;

// 同一字段两边分别改动不同子树时，候选必须逐节点等于两边改动的并集。
// 仅在一边完全没动该子树时允许增删元素，避免猜测数组索引或参数顺序。
function combines(base: unknown, a: unknown, b: unknown, result: unknown): boolean {
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
  if (same(base, a)) return same(b, result);
  if (same(base, b) || same(a, b)) return same(a, result);
  if (!Array.isArray(base) || !Array.isArray(a) || !Array.isArray(b) || !Array.isArray(result)) return false;
  if (![a, b, result].every(n => n.length === base.length && n[0] === base[0])) return false;
  return base.every((child, i) => combines(child, a[i], b[i], result[i]));
}

// 只在文件内没有同名绑定、赋值或动态作用域时使用内置转换规则。
function builtinCalls(src: ts.SourceFile, t: typeof ts) {
  const allowed = new Set(["Boolean", "Math", "Number"]);
  function scan(n: ts.Node) {
    if (t.isWithStatement(n) || (t.isIdentifier(n) && n.text === "eval")) allowed.clear();
    if (t.isIdentifier(n) && allowed.has(n.text)) {
      const p = n.parent;
      const target = t.isPropertyAccessExpression(p) && p.expression === n && !p.questionDotToken &&
        ((n.text === "Math" && ["min", "max"].includes(p.name.text)) ||
         (n.text === "Number" && p.name.text === "isNaN")) ? p : n;
      if (!t.isCallExpression(target.parent) || target.parent.expression !== target || target.parent.questionDotToken) {
        allowed.delete(n.text);
      }
    }
    n.forEachChild(scan);
  }
  scan(src);
  return allowed;
}

// 只在十进制数字串分支内识别冗余下界。整个分支固定为 const 转换后直接 return，
// 保留输入、转换、上界、乘数和控制条件；日期差、负数、可变变量一律不推断。
function unsignedReturn(n: ts.IfStatement, t: typeof ts) {
  const guard = n.expression;
  if (n.elseStatement || !t.isBlock(n.thenStatement) || n.thenStatement.statements.length !== 2 ||
      !t.isCallExpression(guard) || guard.questionDotToken || guard.arguments.length !== 1 ||
      !t.isPropertyAccessExpression(guard.expression) || guard.expression.questionDotToken ||
      guard.expression.name.text !== "test" || !t.isRegularExpressionLiteral(guard.expression.expression) ||
      !["/^[0-9]+$/", "/^\\d+$/"].includes(guard.expression.expression.text)) return;
  const raw = guard.arguments[0];
  // RegExp.test 也能接收对象，但对象的字符串转换和数值转换可能不同。
  // 只适用于由字符串形参 trim 得到的局部常量。
  if (!t.isIdentifier(raw) || !t.isBlock(n.parent) || !t.isFunctionDeclaration(n.parent.parent)) return;
  const fn = n.parent.parent;
  const declarations = n.parent.statements.filter(t.isVariableStatement)
    .filter(s => s.end < n.getStart() && s.declarationList.flags & t.NodeFlags.Const)
    .flatMap(s => [...s.declarationList.declarations]).filter(d => d.name.getText() === raw.getText());
  const source = declarations[0]?.initializer;
  if (declarations.length !== 1 || !source || !t.isCallExpression(source) || source.questionDotToken ||
      source.arguments.length || !t.isPropertyAccessExpression(source.expression) || source.expression.questionDotToken ||
      source.expression.name.text !== "trim" || !t.isIdentifier(source.expression.expression)) return;
  const input = source.expression.expression.text;
  const type = fn.parameters.find(p => t.isIdentifier(p.name) && p.name.text === input)?.type;
  if (!type) return;
  const types = t.isUnionTypeNode(type) ? type.types : [type];
  if (!types.some(v => v.kind === t.SyntaxKind.StringKeyword) ||
      !types.every(v => ["string", "null", "undefined"].includes(v.getText()))) return;
  const [assign, ret] = n.thenStatement.statements;
  if (!t.isVariableStatement(assign) || !(assign.declarationList.flags & t.NodeFlags.Const) ||
      assign.declarationList.declarations.length !== 1 || !t.isReturnStatement(ret) || !ret.expression) return;
  const { name, initializer: init } = assign.declarationList.declarations[0];
  if (!t.isIdentifier(name) || name.text === raw.text || !init || !t.isCallExpression(init) || init.expression.getText() !== "Number" ||
      init.arguments.length !== 1 || init.arguments[0].getText() !== raw.getText()) return;
  const cap = ret.expression;
  if (!t.isCallExpression(cap) || cap.expression.getText() !== "Math.min" || cap.arguments.length !== 2 ||
      !(t.isIdentifier(cap.arguments[0]) || t.isNumericLiteral(cap.arguments[0]))) return;
  const floor = cap.arguments[1];
  if (t.isCallExpression(floor) && (floor.expression.getText() !== "Math.max" || floor.arguments.length !== 2 ||
      floor.arguments[0].getText() !== "0")) return;
  const product = t.isCallExpression(floor) ? floor.arguments[1] : floor;
  if (!t.isBinaryExpression(product) || product.operatorToken.kind !== t.SyntaxKind.AsteriskToken ||
      product.left.getText() !== name.getText() || !t.isNumericLiteral(product.right)) return;
  const factor = Number(product.right.text);
  if (factor > 0 && Number.isFinite(factor)) return { ret, source, assign, cap: cap.arguments[0], product };
}

function jsAnchors(src: ts.SourceFile, t: typeof ts, named: NamedNodes): Anchor[] {
  if ((src as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) {
    throw new Error("syntax error");
  }
  const K = t.SyntaxKind;
  const builtins = builtinCalls(src, t);
  const compound = new Map([
    [K.AsteriskEqualsToken, K.AsteriskToken], [K.PlusEqualsToken, K.PlusToken],
    [K.MinusEqualsToken, K.MinusToken], [K.SlashEqualsToken, K.SlashToken],
  ]);
  // 仅处理普通标识符，绝不把 getObj().x += y 当作求值两次的表达式。
  function shape(n: ts.Node, booleanPosition = false): unknown {
    if (t.isParenthesizedExpression(n) && !t.isOptionalChain(n.expression)) return shape(n.expression, booleanPosition);
    if (booleanPosition && builtins.has("Boolean") && t.isCallExpression(n) &&
        t.isIdentifier(n.expression) && n.expression.text === "Boolean" && n.arguments.length === 1 &&
        !t.isSpreadElement(n.arguments[0]) && !n.typeArguments) return shape(n.arguments[0], true);
    if (t.isNumericLiteral(n) || t.isStringLiteral(n)) return [n.kind, n.text];
    if (t.isToken(n)) return [n.kind, n.getText(src)];
    if (t.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      const mapped = compound.get(op);
      if (mapped && t.isIdentifier(n.left)) {
        return [n.kind, K.EqualsToken, shape(n.left), [n.kind, mapped, shape(n.left), shape(n.right)]];
      }
      const truth = booleanPosition && (op === K.BarBarToken || op === K.AmpersandAmpersandToken);
      return [n.kind, op, shape(n.left, truth), shape(n.right, truth)];
    }
    if (booleanPosition && t.isPrefixUnaryExpression(n) && n.operator === K.ExclamationToken &&
        t.isPrefixUnaryExpression(n.operand) && n.operand.operator === K.ExclamationToken) {
      return shape(n.operand.operand, true);
    }
    return [n.kind, ...n.getChildren(src).filter(child => child.kind !== K.SemicolonToken)
      .map(child => shape(child, t.isIfStatement(n) && n.expression === child))];
  }

  const anchors: Anchor[] = [];
  function visit(n: ts.Node, scope: string) {
    if (t.isBlock(n) || t.isSourceFile(n)) {
      n.forEachChild(child => visit(child, scope));
      return;
    }
    const parent = n.parent;
    const item = t.isArrayLiteralExpression(parent) || t.isPropertyAssignment(n);
    if ((item || t.isStatement(n)) && n.getWidth(src) <= 3000) {
      const line = src.getLineAndCharacterOfPosition(n.getStart(src)).line;
      const tree = shape(n);
      const key = JSON.stringify([scope, tree]);
      const inline = t.isStatement(n) || t.isPropertyAssignment(n) ||
        (t.isArrayLiteralExpression(parent) && t.isStringLiteral(n) && scope.includes("/target:"));
      anchors.push([line, key, inline ? n.getText(src) : undefined]);
      // 解构可能从多行压成一行。完整声明（包括来源、别名、默认值）一致才映射各成员。
      if (t.isVariableStatement(n)) {
        n.declarationList.declarations.forEach((decl, i) => {
          if (!t.isObjectBindingPattern(decl.name)) return;
          decl.name.elements.forEach((e, j) => {
            anchors.push([src.getLineAndCharacterOfPosition(e.getStart(src)).line, "binding:" + i + ":" + j + key]);
          });
        });
      }
      // 多行调用中，证据可能是最后一个参数所在行。仍以整个语句作比较。
      const end = src.getLineAndCharacterOfPosition(n.end).line;
      if (end !== line && t.isExpressionStatement(n)) anchors.push([end, "end:" + key]);
      if (t.isPropertyAssignment(n) && t.isIdentifier(n.name) && scope.includes("/target:")) {
        const id = JSON.stringify([scope, n.name.text]);
        named.set(id, named.has(id) ? null : { line, tree });
      }
    }
    // 同样的语句移入另一个函数、条件或分支，不能拿来证明原逻辑还在。
    if (t.isFunctionLike(n)) scope += "/fn:" + (n.name?.getText(src) ?? "<anonymous>");
    if (t.isVariableDeclaration(n) || t.isPropertyAssignment(n)) scope += "/target:" + n.name.getText(src);
    if (t.isIfStatement(n)) {
      const control = scope + "/if:" + JSON.stringify(shape(n.expression, true));
      if (builtins.has("Math") && builtins.has("Number")) {
        const proof = unsignedReturn(n, t);
        if (proof) {
          const key = JSON.stringify(["unsigned-min", control, shape(proof.source), shape(proof.assign), shape(proof.cap), shape(proof.product)]);
          anchors.push([src.getLineAndCharacterOfPosition(proof.ret.getStart()).line, key]);
        }
      }
      visit(n.thenStatement, control + "/then");
      if (n.elseStatement) visit(n.elseStatement, control + "/else");
      return;
    }
    if (t.isIterationStatement(n, false) || t.isSwitchStatement(n) || t.isTryStatement(n)) return;
    n.forEachChild(child => visit(child, scope));
  }
  visit(src, "");
  return anchors;
}

// 一方只重命名一个解构导入，另一方改写调用位置。逐个验证标识符后还要核对
// 两对完整文件的打印结果，不能仅凭候选出现新名称就推断迁移成功。
function checkRename(t: typeof ts, sources: ts.SourceFile[], groups: Anchor[][]): Side | undefined {
  const ids = sources.map(src => {
    const nodes: ts.Identifier[] = [];
    function visit(n: ts.Node) {
      if (t.isIdentifier(n)) nodes.push(n);
      else n.forEachChild(visit);
    }
    visit(src);
    return nodes;
  });
  for (const side of [1, 2]) {
    const other = 3 - side;
    if (ids[0].length !== ids[side].length || ids[other].length !== ids[3].length) continue;
    const first = ids[0].findIndex((n, i) => n.text !== ids[side][i].text);
    if (first < 0) continue;
    const from = ids[0][first].text, to = ids[side][first].text;
    function origin(id: ts.Identifier) {
      const binding = id.parent;
      if (!t.isBindingElement(binding) || binding.propertyName || binding.initializer || binding.dotDotDotToken ||
          !t.isObjectBindingPattern(binding.parent) || !t.isVariableDeclaration(binding.parent.parent)) return;
      const { initializer: init, parent: list } = binding.parent.parent;
      if (!t.isVariableDeclarationList(list) || !(list.flags & t.NodeFlags.Const) ||
          !t.isVariableStatement(list.parent) || !t.isSourceFile(list.parent.parent)) return;
      if (init && t.isCallExpression(init) && t.isIdentifier(init.expression) && init.expression.text === "require" &&
          init.arguments.length === 1 && t.isStringLiteral(init.arguments[0])) return init.arguments[0].text;
    }
    const source = origin(ids[0][first]);
    if (!source) continue;
    const printer = t.createPrinter();
    function matches(a: number, b: number) {
      const src = sources[a];
      if (ids[a].some(n => n.text === to) || ids[b].some(n => n.text === from)) return false;
      const changed = ids[a].filter(n => n.text === from);
      if (changed.length < 2 || changed.length !== ids[b].filter(n => n.text === to).length ||
          origin(changed[0]) !== source || changed.slice(1).some(n =>
            !(t.isCallExpression(n.parent) || t.isNewExpression(n.parent)) || n.parent.expression !== n)) return false;
      const pieces: string[] = [];
      let start = 0;
      for (const n of changed) {
        pieces.push(src.text.slice(start, n.getStart(src)), to);
        start = n.end;
      }
      const renamed = t.createSourceFile(src.fileName, pieces.join("") + src.text.slice(start), t.ScriptTarget.Latest, true);
      return printer.printFile(renamed) === printer.printFile(sources[b]);
    }
    if (!matches(0, side) || !matches(other, 3)) continue;
    const changed = [side, 3].map(i => ids[i].filter(n => n.text === to));
    if (changed[0].length !== changed[1].length) continue;
    for (const [j, i] of [side, 3].entries()) {
      changed[j].forEach((n, k) => groups[i].push([sources[i].getLineAndCharacterOfPosition(n.getStart()).line, "rename:" + k]));
    }
    // 另一方的完整文件除改名和排版外未变。模型仍需另引该方的特有代码。
    return other === 1 ? "ours" : "theirs";
  }
}

// -I -S 隔离导入路径，四个版本共用一次解释器启动。每个节点带函数与控制分支上下文。
const python = String.raw`
import ast,copy,json,re,sys
def collect(src):
    out=[]
    functions={}
    lines=src.encode('utf8').split(b'\n')
    def segment(n):
        if n.lineno==n.end_lineno:
            return lines[n.lineno-1][n.col_offset:n.end_col_offset].decode('utf8')
    def walk(n, scope):
        if isinstance(n, (ast.stmt, ast.keyword)) and n.end_lineno-n.lineno <= 40:
            out.append([n.lineno-1, repr((scope,ast.dump(n))),segment(n)])
        if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)) and ast.get_docstring(n,clean=False) is not None:
            # 分开记录文档和其余整棵树，保留装饰器、参数、返回标注与全部可执行语句。
            key=(scope,type(n).__name__,n.name)
            if key in functions:
                functions[key]=None
            else:
                doc=n.body[0]
                n.body=n.body[1:]
                functions[key]=(n.lineno-1,ast.dump(n),ast.dump(doc))
                n.body.insert(0,doc)
        if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)):
            scope += (type(n).__name__,n.name)
        if isinstance(n,ast.If):
            for branch in ('body','orelse'):
                for child in getattr(n,branch):
                    walk(child,scope+(ast.dump(n.test),branch))
            return
        if isinstance(n,(ast.For,ast.AsyncFor,ast.While,ast.Try,ast.With,ast.AsyncWith)):
            return
        if isinstance(n,ast.Assign):
            scope += tuple(ast.dump(x) for x in n.targets)
        if isinstance(n,ast.keyword):
            scope += (n.arg,)
        if isinstance(n,ast.Call) and isinstance(n.func,ast.Name) and n.func.id == 'setup':
            for kw in n.keywords:
                if kw.arg != 'install_requires' or not isinstance(kw.value,(ast.List,ast.Tuple)):
                    continue
                for el in kw.value.elts:
                    if not isinstance(el,ast.Constant) or not isinstance(el.value,str):
                        continue
                    # 仅支持单个包名、比较符和数字版本。其他字符串的空格可能有语义。
                    spec=re.fullmatch(r'([A-Za-z0-9_.-]+)[ \t]*(>=|<=|==|!=|~=|>|<)[ \t]*([0-9]+(?:\.[0-9]+)*)',el.value)
                    if spec:
                        out.append([el.lineno-1,repr((scope,'setup.install_requires',spec.groups())),segment(el)])
        if isinstance(n,(ast.List,ast.Tuple)):
            for el in n.elts:
                raw=segment(el) if isinstance(el,ast.Constant) and isinstance(el.value,str) and scope else None
                out.append([el.lineno-1, repr((scope,type(n).__name__,ast.dump(el))),raw])
        for child in ast.iter_child_nodes(n):
            walk(child,scope)
    tree=ast.parse(src)
    walk(tree,())
    return out,functions,tree
groups,functions,trees=zip(*(collect(s) for s in json.load(sys.stdin.buffer)))

# setup.py：一边只更新依赖版本，另一边将条件 append 搬到安装列表。
# 在搬迁方的完整模块上逐项重放版本变化，必须与候选 AST 完全一致。
def dependencies(tree):
    uses=[kw.value for n in ast.walk(tree) if isinstance(n,ast.Call) and isinstance(n.func,ast.Name)
          and n.func.id=='setup' for kw in n.keywords if kw.arg=='install_requires']
    if len(uses)!=1 or not isinstance(uses[0],ast.Name):
        return
    name=uses[0].id
    lists=[n.value for n in tree.body if isinstance(n,ast.Assign) and len(n.targets)==1
           and isinstance(n.targets[0],ast.Name) and n.targets[0].id==name and isinstance(n.value,ast.List)]
    if len(lists)!=1 or not all(isinstance(x,ast.Constant) and isinstance(x.value,str) for x in lists[0].elts):
        return
    calls=[n for n in ast.walk(tree) if isinstance(n,ast.Call) and isinstance(n.func,ast.Attribute)
           and isinstance(n.func.value,ast.Name) and n.func.value.id==name and n.func.attr=='append']
    if len(calls)>1 or len([n for n in ast.walk(tree) if isinstance(n,ast.Name) and n.id==name])!=2+len(calls):
        return
    items=lists[0].elts[:]
    if calls:
        call=calls[0]
        if len(call.args)!=1 or call.keywords or not isinstance(call.args[0],ast.Constant) or not isinstance(call.args[0].value,str):
            return
        if not any(isinstance(n,ast.If) and not n.orelse and len(n.body)==1 and isinstance(n.body[0],ast.Expr)
                   and n.body[0].value is call and n.lineno>lists[0].end_lineno for n in tree.body):
            return
        items.append(call.args[0])
    return name,items,bool(calls)

def moved_dependency(side):
    if not any(isinstance(n,ast.If) for n in trees[0].body):
        return
    before=copy.deepcopy(trees[0])
    expected=copy.deepcopy(trees[3-side])
    parts=[dependencies(tree) for tree in (before,trees[side],expected,trees[3])]
    if not all(parts) or len({p[0] for p in parts})!=1 or [p[2] for p in parts]!=[True,True,False,False]:
        return
    base,updated,moved,result=[p[1] for p in parts]
    if [x.value for x in base]!=[x.value for x in moved] or len(updated)!=len(base) or len(result)!=len(base):
        return
    if updated[-1].value==base[-1].value:
        return
    for old,new,dest in zip(base,updated,moved):
        if old.value==new.value:
            continue
        def spec(value):
            return re.fullmatch(r'([a-zA-Z0-9_.-]+)(?:>=\d+(?:\.\d+)*)?(;.*)?',value)
        a,b=spec(old.value),spec(new.value)
        if not a or not b or a.groups()!=b.groups() or '>=' not in new.value.split(';')[0]:
            return
        old.value=dest.value=new.value
    if ast.dump(before)!=ast.dump(trees[side]) or ast.dump(expected)!=ast.dump(trees[3]):
        return
    key=repr(('moved-dependency',parts[0][0],updated[-1].value))
    groups[side].append([updated[-1].lineno-1,key])
    groups[3].append([result[-1].lineno-1,key])
    # 另一方保留的是列表位置，旧版本号本身不能作为候选的引用证据。
    groups[3-side].append([moved[-1].lineno-1,'position:'+key])
    groups[3].append([result[-1].lineno-1,'position:'+key])

if any(isinstance(n,ast.keyword) and n.arg=='install_requires' for n in ast.walk(trees[0])):
    for side in (1,2):
        moved_dependency(side)
for key,base in functions[0].items():
    result=functions[3].get(key)
    if not base or not result:
        continue
    for side in (1,2):
        code=functions[side].get(key)
        docs=functions[3-side].get(key)
        if not code or not docs or code[2]!=base[2] or docs[1]!=base[1]:
            continue
        if code[1]!=base[1] and docs[2]!=base[2] and result[1:]==(code[1],docs[2]):
            for i in (side,3):
                groups[i].append([functions[i][key][0],repr(('combined-function',key))])
print(json.dumps(groups))
`;

function extract(file: string, texts: string[]): { groups: Anchor[][]; preserved?: Side } | undefined {
  if (/\.[cm]?[jt]sx?$/i.test(file)) {
    const t: typeof ts = require("typescript");
    const named = texts.map((): NamedNodes => new Map());
    const sources = texts.map(text => t.createSourceFile(file, text, t.ScriptTarget.Latest, true));
    const groups = sources.map((src, i) => jsAnchors(src, t, named[i]));
    for (const [id, base] of named[0]) {
      const [a, b, result] = named.slice(1).map(nodes => nodes.get(id));
      if (!base || !a || !b || !result) continue;
      const values = [base, a, b, result].map(n => JSON.stringify(n.tree));
      if (new Set(values).size !== 4 || !combines(base.tree, a.tree, b.tree, result.tree)) continue;
      for (const [i, node] of [a, b].entries()) {
        const key = "combined:" + i + id;
        groups[i + 1].push([node.line, key]);
        groups[3].push([result.line, key]);
      }
    }
    return { groups, preserved: checkRename(t, sources, groups) };
  }
  if (/\.pyi?$/i.test(file)) {
    const r = spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-S", "-c", python], {
      cwd: path.dirname(process.execPath), input: JSON.stringify(texts), encoding: "utf8", timeout: 4000,
      maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    });
    if (r.status === 0) return { groups: JSON.parse(r.stdout) };
  }
}

/** 只认可单侧新增且在候选里唯一出现的完整节点。缺解析器、无效语法等情况一律保留原文本限制。 */
export function syntaxEvidence(file: ReviewFile): Evidence | undefined {
  try {
    const texts = [file.base ?? "", file.ours, file.theirs, file.candidate];
    const extracted = extract(file.path, texts);
    if (!extracted) return;
    const { groups, preserved } = extracted;
    const fragments = new Map<string, string>();
    const [base, ours, theirs, candidate] = groups.map((group, index) => {
      const lines = texts[index].split("\n");
      const map = new Map<string, string>();
      for (const [line, key, fragment] of group) {
        map.set(key, map.has(key) ? "" : lines[line].trim());
        if (index === 3 && fragment && !fragment.includes("\n") && fragment.length <= 512) {
          fragments.set(key, fragment);
        }
      }
      return map;
    });
    function match(side: Map<string, string>, other: Map<string, string>) {
      const original = new Set<string>(), matched = new Set<string>(), nodes = new Set<string>();
      for (const [key, line] of side) {
        const result = candidate.get(key);
        if (!line || !result || base.has(key) || other.has(key)) continue;
        original.add(line);
        if (key.startsWith("position:")) continue;
        matched.add(result);
        const fragment = fragments.get(key);
        if (fragment) nodes.add(fragment);
      }
      return { original, candidate: matched, nodes };
    }
    const result: Evidence = { ours: match(ours, theirs), theirs: match(theirs, ours) };
    if (preserved) result[preserved].preserved = true;
    return result;
  } catch {
    return undefined;
  }
}
