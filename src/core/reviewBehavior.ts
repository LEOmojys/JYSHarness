/** 合并前冻结的手工或自动验收用例。JS 在 QuickJS/WASM 运行，Python 元数据仅作静态查询。 */
import type { QuickJSWASMModule } from "quickjs-emscripten";
import type { ReviewFile } from "./conflictReview.ts";
import type { ReviewSource } from "./reviewDependencies.ts";
import { metadataValues } from "./reviewMetadata.ts";

type Check = { name: string; run: string; expect: string; combined?: true };
export type BehaviorSpec = { path: string; policy: string; setup: string; checks: Check[] };
export type GeneratedSpec = BehaviorSpec & { baseline: Observation[]; combinations?: Combination[] };
type Combination = { name: string; requirements: number[]; order?: "ours-first" | "theirs-first"; reverse?: string };

export function repairAttempts(value: number | undefined, automatic: boolean, manual: boolean): number {
  if (value === undefined) return automatic ? 2 : 0;
  if ((!automatic && !manual) || !Number.isInteger(value) || value < 0 || value > 3) {
    throw new Error("--repair-attempts 需要配合 --auto-behavior 或 --behavior，取值为 0 到 3 的整数");
  }
  return value;
}
const stages = ["base", "ours", "theirs", "candidate"] as const;
type Observation = Record<typeof stages[number], string> & { name: string; expect: string };
export type BehaviorReport = { path: string; policy: string; observations: Observation[]; combinations?: Combination[];
  generated?: Pick<BehaviorSpec, "setup" | "checks"> };

export function behaviorSpecs(value: unknown): BehaviorSpec[] {
  const str = (v: unknown, max: number) => typeof v === "string" && v.trim() && v.length <= max;
  if (!Array.isArray(value) || !value.length || value.length > 8 ||
      Buffer.byteLength(JSON.stringify(value)) > 65536) throw new Error("行为验证需要 1 至 8 个文件，合计最多 64 KiB");
  const paths = new Set<string>();
  for (const item of value) {
    if (!str(item?.path, 512) || !/(?:\.c?js|(?:^|\/)setup\.py)$/i.test(item.path) || paths.has(item.path) ||
        !str(item.policy, 1024) || typeof item.setup !== "string" ||
        !Array.isArray(item.checks) || !item.checks.length || item.checks.length > 16) {
      throw new Error("行为验证配置无效，需要唯一的 JS 或 setup.py 文件、policy、setup 和 1 至 16 个 checks");
    }
    paths.add(item.path);
    const names = new Set<string>();
    for (const c of item.checks) {
      if (!str(c?.name, 160) || names.has(c.name) || !str(c.run, 8192) || !str(c.expect, 256)) {
        throw new Error("行为断言需要唯一名称、运行代码和预期字符串");
      }
      names.add(c.name);
    }
  }
  return value;
}

// 每个输入和每个检查重新建 VM。只接受短字符串，不展开来宾对象、异常或 Promise。
function observe(engine: QuickJSWASMModule, program: string, deadline: number): string {
  const vm = engine.newContext();
  try {
    vm.runtime.setMemoryLimit(8 * 1024 * 1024);
    vm.runtime.setMaxStackSize(256 * 1024);
    vm.runtime.setInterruptHandler(() => Date.now() >= deadline);
    const r = vm.evalCode(program, "probe.js", { type: "global" });
    if (r.error) {
      r.error.dispose();
      throw new Error("脚本异常或超时");
    }
    try {
      if (vm.typeof(r.value) !== "string" || vm.runtime.hasPendingJob()) throw new Error("需要同步字符串结果");
      const output = vm.getString(r.value);
      if (!output.trim() || output.length > 256 || Date.now() >= deadline) throw new Error("结果为空、过长或超时");
      return output;
    } finally { r.value.dispose(); }
  } finally { vm.dispose(); }
}

export async function probeBehavior(files: ReviewFile[], specs: BehaviorSpec[], related: ReviewSource[] = []) {
  const engine = specs.some(s=>/\.c?js$/i.test(s.path)) ? await import("quickjs-emscripten").then(m => m.getQuickJS()).catch(() => {
    throw new Error("行为验证需要安装 quickjs-emscripten，无法验证时必须人工处理");
  }) : undefined;
  const end = Date.now() + 8000;
  const sources = Object.fromEntries(related.map(s => [s.path, s.candidate]));
  const reports: BehaviorReport[] = [];
  for (const { path, setup, policy, checks } of behaviorSpecs(specs)) {
    const file = files.find(f => f.path === path);
    if (!file || file.base === null) throw new Error("行为验证缺少三方冲突版本：" + path);
    if (/\.py$/i.test(path)) {
      if (setup) throw new Error("静态元数据验收不允许 setup 脚本");
      const [base,ours,theirs,candidate] = metadataValues(stages.map(k=>file[k]!),checks.map(c=>c.run));
      reports.push({path,policy,observations:checks.map(({name,expect},i)=>({
        name,expect,base:base[i],ours:ours[i],theirs:theirs[i],candidate:candidate[i],
      }))});
      continue;
    }
    if (!engine) throw new Error("缺少 JavaScript 解释器");
    const observations: Observation[] = [];
    for (const { name, run, expect } of checks) {
      const row = { name, expect } as Observation;
      for (const stage of stages) {
        if (Date.now() >= end) throw new Error("行为验证超时");
        // 源码作为函数体传入，无法闭合外层测试，也看不到答案、版本标签或其他版本。
        const code = [
          "(function(){'use strict';",
          "const related = JSON.parse(" + JSON.stringify(JSON.stringify(sources)) + ");",
          setup,
          "const mod = {exports:{}};",
          "Function('module','exports','require'," + JSON.stringify(file[stage]) + ")(mod,mod.exports,typeof require === 'function' ? require : undefined);",
          "const subject = mod.exports;",
          run,
          "})()",
        ].join("\n");
        try { row[stage] = observe(engine, code, Math.min(end, Date.now() + 250)); }
        catch (e) { throw new Error(path + " " + name + " " + stage + " 行为验证失败：" + String(e)); }
      }
      observations.push(row);
    }
    reports.push({ path, policy, observations });
  }
  if (Buffer.byteLength(JSON.stringify(reports)) > 32768) throw new Error("行为验证报告过大");
  return reports;
}

// 一边的独有行为须同时区别于祖先和对方。两个分支不能用同一个检查作证。
export function witness(report: BehaviorReport, side: "ours" | "theirs", name?: string) {
  return report.observations.some(r => (name === undefined || name === r.name) &&
    !report.combinations?.some(c => c.name === r.name) &&
    r.candidate === r.expect && r[side] === r.expect && r.base !== r.expect &&
    r[side === "ours" ? "theirs" : "ours"] !== r.expect);
}
