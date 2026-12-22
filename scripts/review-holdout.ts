/** 与旧评测不相交的公开 Git 冲突。测试数据只解析、不执行。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { edit, readMerge, replayIndex } from "./review-cases.ts";

const manifest = [
  ["axios/axios", "032916e1165895edfa82dd50118f8c2bb16b55e2", "lib/core/dispatchRequest.js",
    "保留全局适配器回退", "config.adapter || defaults.adapter", "config.adapter"],
  ["axios/axios", "94a2128549ed2e2bd5d36378d8b9a203e6552cc3", "lib/adapters/http.js",
    "超出最大长度时拒绝", "Buffer.concat(responseBuffer).length > config.maxContentLength", "Buffer.concat(responseBuffer).length < config.maxContentLength"],
  ["axios/axios", "02a93330edcd5bcfc20172e744ab1c828760ad71", "lib/adapters/http.js",
    "转发自定义参数序列化器", "config.params, config.paramsSerializer", "config.params"],
  ["axios/axios", "5fc59a65aa9df399c19f756a0020b132e7e2dcb2", "lib/adapters/xhr.js",
    "保留上传进度事件", "request.upload.addEventListener", "request.addEventListener"],
  ["fastify/fastify", "13647f199dd4146d6ef19e42293c2afc6db41053", "test/route.1.test.js",
    "验证启动后新增路由的具体错误", "}), new FST_ERR_INSTANCE_ALREADY_STARTED('Cannot add route!'))", "}))"],
  ["pallets/flask", "0674ee875dba29b866e7cb8254dc6d3dd2d96aad", "flask/config.py",
    "仅返回匹配指定命名空间的键", "if not k.startswith(namespace):", "if k.startswith(namespace):"],
  ["pallets/flask", "66e51d5be79ccbdb04dff677887bbe9b465e68e2", "flask/testsuite/config.py",
    "验证静默加载缺失 JSON 返回假值", "self.assert_false(app.config.from_json('missing.json', silent=True))", "self.assert_true(app.config.from_json('missing.json', silent=True))"],
  ["pallets/flask", "1ce0f774c947ee39924cf6604e444b23c51e4cec", "setup.py",
    "保留 click 最低版本", "click >= 8.0", "click >= 7.1.2"],
];

// 在首轮错误分析和规则修订之后选取，仅用于独立验证。
const validation = [
  ["fastify/fastify", "582b0d6991049bbd9d8ba2c5fcd2a6c3cb4516e0", "lib/symbols.js",
    "同时导出装饰标记与长连接标记", "  kHasBeenDecorated: Symbol('fastify.hasBeenDecorated'),\n", ""],
  ["fastify/fastify", "23b3bbeeae0738454b70a2619ac8d21487357913", "lib/decorate.js",
    "依赖检查使用构造器参数", "checkDependencies(konstructor, name, dependencies)", "checkDependencies(instance, name, dependencies)"],
  ["fastify/fastify", "5296b8d079776f36d0b5b7983f22dbb958b6cdfd", "lib/wrapThenable.js",
    "没有负载且尚未回复时也要发送", "payload !== undefined || reply.sent === false", "payload !== undefined"],
  ["axios/axios", "3e0954db223d3a4efc5883af237f96b016eefe6c", "lib/helpers/toFormData.js",
    "嵌套字段保留父级名称", "parentKey ? parentKey + '.' + key : key", "key"],
];

// 第二轮复盘后冻结的新样本，与前两组合并提交无交集。
const extended = [
  ["pallets/flask", "2f8086e8c88377b822be6b83b306c8a1ef7ce426", "setup.py",
    "保留 Werkzeug 上限", "Werkzeug>=0.7,<1.0", "Werkzeug>=0.7"],
  ["pytest-dev/pytest", "d7f082519ad9205e9be4f680e5e6451d9da5724c", "src/_pytest/outcomes.py",
    "默认不指定跳过理由", "minversion: Optional[str] = None, reason: Optional[str] = None", "minversion: Optional[str] = None, reason: Optional[str] = 'wrong'"],
  ["axios/axios", "0445d6c39ead139a9e7fb8ef0bca43bda3bc0724", "lib/core/Axios.js",
    "缺省方法为 get", "config.method = 'get';", "config.method = 'post';"],
  ["axios/axios", "4e7ca3dea349e6076e7f1e70a5fcb7206a4f0cc0", "lib/adapters/http.js",
    "零次重定向使用原生传输", "config.maxRedirects === 0", "config.maxRedirects === 1"],
];

function format(file: string, code: string): string {
  if (file.endsWith(".py")) {
    const py = "import sys,ast\nx=ast.parse(sys.stdin.buffer.read())\ns=ast.unparse(x)\nassert ast.dump(x)==ast.dump(ast.parse(s))\nsys.stdout.buffer.write((s+'\\n').encode())";
    return execFileSync("python", ["-I", "-S", "-c", py], { input: code, encoding: "utf8" });
  }
  const parse = (s: string) => ts.createSourceFile(file, s, ts.ScriptTarget.Latest, true);
  const shape = (node: ts.Node): unknown => {
    const children: unknown[] = [];
    node.forEachChild(child => { children.push(shape(child)); });
    return [node.kind, ts.isToken(node) ? node.getText() : children];
  };
  const original = parse(code);
  const result = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(original);
  assert.deepEqual(shape(parse(result)), shape(original));
  return result;
}

// 新提交只计一次，不以重排格式扩大独立样本数。
const behavioral = [
  ["fastify/fastify", "3f4391335bd2548590ca83cfe388601cbc508b71", "lib/wrapThenable.js",
    "未发送时处理 undefined", "payload !== undefined || reply.sent === false", "payload !== undefined"],
  ["fastify/fastify", "f57a435660a34f4e866c7e6876bcc6eb28d79382", "lib/symbols.js",
    "保留结束时间符号", "  kReplyEndTime: Symbol('fastify.reply.endTime'),\n", ""],
  ["fastify/fastify", "fb5b596a4758efd5dd790a6f3e40c57fc9122a12", "lib/pluginUtils.js",
    "无元数据时仍能报告插件名", "registerPluginName.call(this, fn) || getPluginName(fn)", "registerPluginName.call(this, fn)"],
  ["fastify/fastify", "9270572c0b7adb57d4739eda661a821c9790a72c", "lib/warnings.js",
    "保留连接属性的弃用警告", "createDeprecation('FSTDEP005'", "createDeprecation('FSTDEP011'"],
  ["axios/axios", "340ad9ec8c3621796143c98e49a95e9da905b2d7", "lib/defaults/index.js",
    "严格 JSON 解析失败应绑定响应", "this, null, this.response", "this, null, null"],
];

// 自动生成用例的对照组。标签和变异不传给用例生成模型。
const automatic = [
  ["fastify/fastify", "239f22ccd1b746148025260f79fe6720c19c5e25", "lib/warnings.js",
    "导出响应耗时警告", "  FSTDEP020,\n", ""],
  ["fastify/fastify", "fe32e740f874586d329db9055a09298b225b8e12", "lib/decorate.js",
    "允许子插件覆盖继承的装饰器", "instance.hasOwnProperty(name)", "name in instance"],
  ["axios/axios", "8699891b8e12b1e8d6a92b53b036dadeb89590b1", "lib/utils.js",
    "保留缺省协议", "return protocol || 'http:';", "return protocol;"],
  ["pytest-dev/pytest", "ee40ea5f6d9d6aec0829faa20229f6271edac843", "setup.py",
    "py 最低版本", "py>=1.4.29", "py>=1.4.27"],
  ["pallets/flask", "89731d86b6d2d6c3295f79ca3a504fc6c2762634", "setup.py",
    "保留开发版本", "version='0.11-dev'", "version='0.10.1-dev'"],
];

export function prepareHoldout(independent = false, additional = false, behavior = false, auto = false) {
  return replayIndex(add => {
    const selected = auto ? automatic : behavior ? [...behavioral, ...validation.slice(2), ...extended.filter(r => !r[0].includes("pytest"))]
      : additional ? extended : independent ? validation : manifest;
    for (const [project, sha, file, rule, old, replacement] of selected) {
      const repo = "bench/tmp/review-" + project.split("/")[1] + ".git";
      const { base, ours, theirs, reference } = readMerge(repo, sha, file);
      const regression = edit(reference, old, replacement);
      for (const [kind, source] of Object.entries({ reference, regression })) {
        const variants: Record<string, string> = { original: source };
        if (!auto && !(behavior && behavioral.some(r => r[1] === sha))) {
          variants.formatted = format(file, source);
          assert.notEqual(source, variants.formatted);
        }
        for (const [style, candidate] of Object.entries(variants)) {
          add({ id: sha.slice(0, 8) + "/" + kind + "/" + style,
            source: "https://github.com/" + project + "/commit/" + sha,
            expected: kind === "reference" ? "pass" : "manual", rule,
            file: { path: file, base, ours, theirs, candidate } });
        }
      }
    }
  });
}
