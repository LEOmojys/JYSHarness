/** 只检查 setup() 的声明，不执行仓库代码，也不接受模型生成的 Python。 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const inspect = String.raw`
import ast, json, sys
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name
from packaging.version import Version

def read(source):
    tree = ast.parse(source)
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func,ast.Name) and n.func.id=='setup']
    if len(calls)!=1: raise ValueError()
    fields = {k.arg:k.value for k in calls[0].keywords}
    def literal(key):
        node = fields[key]
        if isinstance(node, ast.Name):
            assignments = [a.value for a in ast.walk(tree) if isinstance(a,ast.Assign)
                and len(a.targets)==1 and isinstance(a.targets[0],ast.Name) and a.targets[0].id==node.id]
            if len(assignments)!=1: raise ValueError()
            node=assignments[0]
        return ast.literal_eval(node)
    def query(q):
        if q=='version':
            v=literal('version')
            if type(v)!=str: raise ValueError()
            return v
        if q.startswith('classifier:'):
            items=literal('classifiers')
            if type(items) not in (list,tuple): raise ValueError()
            return str(q.split(':',1)[1] in items).lower()
        if not q.startswith('accepts:'): raise ValueError()
        name, version=q.split(':')[1:]
        items=literal('install_requires')
        if type(items) not in (list,tuple): raise ValueError()
        deps=[r for r in map(Requirement,items) if canonicalize_name(r.name)==canonicalize_name(name)]
        if not deps: return 'absent'
        if len(deps)!=1 or deps[0].marker or deps[0].url: raise ValueError()
        return str(Version(version) in deps[0].specifier).lower()
    return [query(q) for q in queries]

sources, queries=json.load(sys.stdin)
print(json.dumps([read(s) for s in sources]))
`;

export function metadataValues(sources: string[], queries: string[]): string[][] {
  if (
    queries.some(
      (q) => !/^(version|classifier:[^\r\n]{1,200}|accepts:[a-zA-Z0-9_.-]{1,100}:[a-zA-Z0-9_.+-]{1,50})$/.test(q),
    )
  ) {
    throw new Error("只允许检查静态版本、分类和依赖版本约束");
  }
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-c", inspect], {
    cwd: path.dirname(process.execPath),
    input: JSON.stringify([sources, queries]),
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 65536,
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error("无法核对 setup.py 静态声明，请检查 Python、packaging 和元数据表达式");
  const values: string[][] = JSON.parse(result.stdout);
  if (values.some((row) => row.length !== queries.length || row.some((v) => !v.trim() || v.length > 256)))
    throw new Error("无效的元数据观察结果");
  return values;
}
