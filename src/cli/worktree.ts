/** `jys worktree …`：列出/预检/合并并行任务的工作树。 */
import path from "node:path";
import { readFileSync, statSync } from "node:fs";
import { behaviorSpecs, repairAttempts, type BehaviorSpec } from "../core/reviewBehavior.ts";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { validateReviewPaths, type ReviewFile } from "../core/conflictReview.ts";
import { createWorktree, ensureExcludedOnce, listWorktrees, mainRepositoryRoot, repositoryRoot, removeWorktree } from "../core/worktrees.ts";
import { currentBranch, mergeBranches, mergeBranchesAsync, mergeRevision, preflightAll } from "../core/worktreeMerge.ts";
import { conflictedFiles, linkDependencies, rebaseWorktree, runVerify, verifyBranches, withMergeQueue, withRepoLock } from "../core/worktreeOps.ts";
import { runMergeQueue } from "../core/mergeQueue.ts";
import { contractCheck } from "../core/mergeContracts.ts";
import { SessionStore } from "../session/store.ts";
import { branchRequirements, setBranchRequirements, validatedRequirements } from "../core/worktreeRequirements.ts";

const NL = String.fromCharCode(10);

function usage(): string {
  return [
    "jys worktree list              列出工作树与分支",
    "jys worktree create <name> [--base <rev>] [--requirement 条件]   建任务工作树并保存本地验收条件",
    "jys worktree requirements <branch> [--requirement 条件 | --clear]  查看、替换或清空本地条件",
    "jys worktree preflight <b1> <b2> …  [--into <br>]   按顺序推演，报告会不会冲突",
    "jys worktree merge <b1> <b2> …      [--into <br>] [--no-ff]   依次合并，冲突即停并回滚",
    "jys worktree verify <b1> … --cmd \"npm test\"   在每个任务工作树里跑验证",
    "jys worktree link <name>                      把主仓库依赖(junction)链进工作树，省磁盘",
    "jys worktree rebase <name> [--onto main]      把任务分支 rebase 到目标分支（base 漂移）",
    "jys worktree conflicts                        列出当前未解决的冲突文件",
    'jys worktree merge … --resolve-with-agent --verify "npm test"     解决冲突后检查双方改动、测试和独立审查',
    '  --regression "命令"   可重复指定，冲突解决后逐条验证业务行为',
    '  --requirement "验收条件"   可重复指定，解决冲突和审查时逐条核对',
    '  --review-file "相对路径"   额外审查暂存树中的关联源文件，可重复指定',
    '  --behavior "验收.json"   冲突时对比 JS 行为或 setup.py 的静态声明',
    '  --auto-behavior   根据两边原始需求和三方源码生成、校准并执行验收用例',
    '  --repair-attempts <0-3>   断言失败后最多修复几轮，自动用例默认 2，手工用例默认 0',
    '  --merge-queue   在独立工作树中验证固定提交链，通过后一次快进，需要 --verify',
    '  --contract-check auto|strict|warn   JS/TS 跨分支接口检查，默认 auto，strict 也阻止警告，warn 仅提示',
    '  --jobs <1-3>   队列中同时验证的候选数，默认 1',
    '  --precheck "命令"   队列每个累积候选先做快速检查，通过后再启动完整测试和下一候选',
    '  --review-cache <checks|exact>   复用校准草案，exact 还复用完整输入一致的审查答复',
    "  --confirm-resolution  独立审查通过后，在终端人工确认候选结果",
    "jys worktree remove <path> [--force]          删工作树",
  ].join(NL);
}

function parseWorktreeArgs(argv: string[]) {
  return parseArgs({ args: argv, allowPositionals: true, options: {
    base: { type: "string" }, into: { type: "string" }, onto: { type: "string" },
    verify: { type: "string" }, cmd: { type: "string" }, force: { type: "boolean" },
    regression: { type: "string", multiple: true }, requirement: { type: "string", multiple: true },
    "review-file": { type: "string", multiple: true }, clear: { type: "boolean" },
    behavior: { type: "string" }, "auto-behavior": { type: "boolean" }, "repair-attempts": { type: "string" },
    "confirm-resolution": { type: "boolean" },
    "contract-check": { type: "string" },
    "merge-queue": { type: "boolean" }, jobs: { type: "string" }, precheck: { type: "string" }, "review-cache": { type: "string" },
    "no-ff": { type: "boolean" }, "force-merge": { type: "boolean" }, "resolve-with-agent": { type: "boolean" },
  } });
}

async function confirmResolution(files: ReviewFile[]): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  for (const file of files) {
    console.log("冲突文件 " + JSON.stringify(file.path));
    for (const [label, content] of [["当前分支", file.ours], ["待合入分支", file.theirs], ["候选结果", file.candidate]]) {
      // 避免文件内容中的终端控制字符覆盖已展示的代码。
      console.log("--- " + label + " ---\n" + content.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "�"));
    }
  }
  const ui = createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  ui.once("SIGINT", () => controller.abort());
  ui.once("close", () => controller.abort());
  try {
    const answer = await ui.question("确认保留双方需求并提交？输入 yes 确认，其他输入取消 ", { signal: controller.signal });
    return answer.trim() === "yes";
  } catch {
    return false;
  } finally {
    ui.close();
  }
}

export async function runWorktree(argv: string[], workspace: string): Promise<number> {
  const repoRoot = await mainRepositoryRoot(workspace);
  if (!repoRoot) {
    console.error("当前目录不在 git 仓库里：" + workspace);
    return 2;
  }
  let parsed: ReturnType<typeof parseWorktreeArgs>;
  try {
    parsed = parseWorktreeArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const action = parsed.positionals[0];
  const run = () => executeWorktree(repoRoot, workspace, parsed);
  const { values: flags } = parsed;
  if (flags["contract-check"] !== undefined && (!["preflight", "merge"].includes(action) ||
      !["auto", "strict", "warn"].includes(flags["contract-check"]))) {
    console.error("--contract-check 仅用于 preflight 或 merge，取值 auto、strict 或 warn");
    return 2;
  }
  if (flags.precheck !== undefined && (!flags["merge-queue"] || !flags.precheck.trim())) {
    console.error("--precheck 需要 --merge-queue 和非空命令");
    return 2;
  }
  if (flags.jobs !== undefined && (!flags["merge-queue"] || !/^[1-3]$/.test(flags.jobs))) {
    console.error("--jobs 仅适用于 --merge-queue，取值 1 到 3");
    return 2;
  }
  if (flags["merge-queue"]) {
    if (action !== "merge" || !flags.verify?.trim()) {
      console.error("--merge-queue 需要 merge 和 --verify");
      return 2;
    }
    try {
      const queued = await withMergeQueue(repoRoot, run);
      if (queued.ok) return queued.value;
      console.error(queued.error);
    } catch (e) { console.error("队列合并失败：" + String(e)); }
    return 1;
  }
  // create/remove 在核心层加锁，供 Web 和 CLI 共用。其余操作把目标查找和验证也纳入同一次加锁。
  if (!["merge", "rebase", "link", "verify", "requirements"].includes(action)) return run();
  const locked = await withRepoLock(repoRoot, run);
  if (!locked.ok) { console.error("拿不到仓库锁：" + locked.error); return 1; }
  return locked.value;
}

async function executeWorktree(repoRoot: string, workspace: string, parsed: ReturnType<typeof parseWorktreeArgs>): Promise<number> {
  const [action = "list", ...positional] = parsed.positionals;
  const flags = parsed.values;
  let requirements: string[];
  let behavior: BehaviorSpec[] | undefined;
  let maxRepairs: number | undefined;
  try {
    if (flags.behavior !== undefined) {
      if (action !== "merge" || !flags["resolve-with-agent"] || positional.length !== 1 || !flags.behavior.trim()) {
        throw new Error("--behavior 需要单个分支和 merge --resolve-with-agent");
      }
      const file = path.resolve(workspace, flags.behavior);
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > 65536) throw new Error("行为验收配置需要不超过 64 KiB 的普通文件");
      behavior = behaviorSpecs(JSON.parse(readFileSync(file, "utf8")));
    }
    const attempts = flags["repair-attempts"];
    if (attempts !== undefined) {
      maxRepairs = repairAttempts(/^\d$/.test(attempts) ? Number(attempts) : NaN, !!flags["auto-behavior"], !!behavior);
    }
    requirements = validatedRequirements(flags.requirement ?? []);
    validateReviewPaths(flags["review-file"] ?? []);
  }
  catch (e) { console.error(String(e)); return 2; }
  const agentMerge = action === "merge" && flags["resolve-with-agent"] && positional.length === 1;
  const queuedAgent = flags["merge-queue"] && flags["resolve-with-agent"];
  const cacheMode = flags["review-cache"];
  if (cacheMode !== undefined && (action !== "merge" || !flags["resolve-with-agent"] ||
      (cacheMode !== "exact" && !(cacheMode === "checks" && flags["auto-behavior"])))) {
    console.error("--review-cache 需要 merge --resolve-with-agent，checks 还需要 --auto-behavior，或使用 exact");
    return 2;
  }
  if (flags["auto-behavior"] && ((!agentMerge && !queuedAgent) || behavior)) {
    console.error("--auto-behavior 需要单分支或队列 merge --resolve-with-agent，不能与 --behavior 同用");
    return 2;
  }
  if ((requirements.length && !agentMerge && action !== "create" && action !== "requirements") ||
      (flags.clear && (action !== "requirements" || requirements.length)) ||
      (flags["review-file"] && (!agentMerge || flags["review-file"].some(file => !file.trim())))) {
    console.error("请检查验收条件参数。合并时 --requirement 和 --review-file 需要单个分支和 --resolve-with-agent");
    return 2;
  }
  if (action === "requirements") {
    const branch = positional[0]?.replace(/^refs\/heads\//, "");
    if (!branch || positional.length !== 1) { console.error("请提供一个本地分支名"); return 2; }
    const revision = mergeRevision(repoRoot, "refs/heads/" + branch);
    if (!revision) { console.error("未找到本地分支"); return 2; }
    try {
      if (flags.clear || requirements.length) setBranchRequirements(repoRoot, branch, requirements);
      console.log(JSON.stringify(branchRequirements(repoRoot, branch, revision), null, 2));
      return 0;
    } catch (e) { console.error(String(e)); return 1; }
  }
  if (flags.regression || flags["confirm-resolution"]) {
    if (action !== "merge" || !flags["resolve-with-agent"] || flags.regression?.some(cmd => !cmd.trim())) {
      console.error("请在 merge --resolve-with-agent 下使用 --regression <非空命令> 或 --confirm-resolution");
      return 2;
    }
    if (flags["confirm-resolution"] && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      console.error("人工确认需要交互式终端，未执行合并");
      return 2;
    }
  }

  if (action === "list") {
    const items = await listWorktrees(repoRoot);
    for (const w of items) {
      const dirty = w.dirty ? " [未提交 " + w.dirty + " 项]" : "";
      console.log((w.isMain ? "* " : "  ") + w.branch.padEnd(24) + " " + w.path + dirty);
    }
    console.log("");
    console.log("主仓库：" + repoRoot + "（当前分支 " + (currentBranch(repoRoot) ?? "分离 HEAD") + "）");
    return 0;
  }

  if (action === "create") {
    const name = positional[0];
    if (!name || positional.length !== 1) { console.log(usage()); return 2; }
    const res = await createWorktree(repoRoot, name, flags.base, requirements);
    if (!res.ok) { console.error("创建失败：" + res.error); return 1; }
    console.log("已创建 " + res.branch + " → " + res.path);
    if (res.copied.length) console.log("已复制本地配置：" + res.copied.join(", "));
    return 0;
  }

  if (action === "preflight" || action === "merge") {
    const branches = positional;
    if (!branches.length) { console.log(usage()); return 2; }
    const into = flags.into ?? currentBranch(repoRoot) ?? undefined;
    if (!into) { console.error("无法确定目标分支，请用 --into 指定"); return 2; }

    const revisions = new Map<string, string>();
    for (const ref of [into, ...branches]) {
      const revision = mergeRevision(repoRoot, ref);
      if (!revision) { console.error("预检失败，无法解析分支：" + ref); return 1; }
      revisions.set(ref, revision);
    }
    const mode = flags["contract-check"];
    const inspect = contractCheck(repoRoot, mode === "strict" || mode === "warn" ? mode : "auto");
    // Queue checks the real detached candidate, including steps after a textual conflict.
    const plan = preflightAll(repoRoot, into, branches, flags["merge-queue"] ? undefined : inspect, revisions);
    console.log("合并计划（目标 " + into + "）：");
    for (const p of plan) {
      if (p.error) { console.error("预检失败：" + p.branch + " — " + p.error); return 1; }
      const tag = p.alreadyMerged ? "已合并，跳过" : p.conflicts ? "冲突：" + p.files.join(", ") : "可以干净合并";
      console.log("  " + p.branch.padEnd(24) + tag);
    }
    if (action === "preflight") return plan.some((p) => p.conflicts) ? 1 : 0;

    const blocked = plan.find((p) => p.conflicts);
    const useAgent = flags["resolve-with-agent"];
    if (blocked && !useAgent) {
      console.log(NL + "预检发现冲突，未执行合并（仓库未被改动）。冲突文件：" + blocked.files.join(", "));
      return 1;
    }
    // 合并前验证：只合并不跑测试等于把回归直接合进主干。
    // 顺序是"先验后合"：任一分支验证失败就不合（--force-merge 可跳过）。
    const verifyCmd = flags.verify?.trim();
    if (useAgent && !verifyCmd) { console.error("--resolve-with-agent 需要 --verify <命令>"); return 2; }
    function readCriteria() {
      const criteria = new Map<string, string[]>();
      if (useAgent) {
        const target = branchRequirements(repoRoot, into!, revisions.get(into!)!);
        const accumulated = [...target];
        for (const ref of branches) {
          const incoming = branchRequirements(repoRoot, ref, revisions.get(ref)!);
          const items = validatedRequirements([...accumulated, ...incoming, ...requirements]);
          criteria.set(ref, items);
          if (queuedAgent) accumulated.push(...incoming);
        }
      }
      return criteria;
    }
    let criteria: Map<string, string[]>;
    try { criteria = readCriteria(); }
    catch (e) { console.error(String(e)); return 1; }
    for (const [ref, items] of criteria) {
      if (items.length) console.log(ref + " 冲突解决时将核对 " + items.length + " 条验收条件");
    }
    async function resolve(dir: string, branch: string) {
      console.log(NL + "冲突：" + branch + " → 交给 agent 解决");
      const { resolveConflictsWithAgent } = await import("./worktreeResolve.ts");
      return resolveConflictsWithAgent(dir, branch, {
        mainRoot: repoRoot, verify: verifyCmd, precheck: flags.precheck?.trim(), regressions: flags.regression, requirements: criteria.get(branch),
        reviewFiles: flags["review-file"], behavior, autoBehavior: flags["auto-behavior"], maxRepairs,
        cacheMode: cacheMode === "exact" || cacheMode === "checks" ? cacheMode : undefined,
        confirm: flags["confirm-resolution"] ? confirmResolution : undefined,
      });
    }
    if (flags["merge-queue"]) {
      await ensureExcludedOnce(repoRoot);
      await runMergeQueue(repoRoot, {
        into, branches, revisions, inspect, verify: verifyCmd!, precheck: flags.precheck?.trim(), jobs: Number(flags.jobs ?? 1),
        noFf: flags["no-ff"], force: flags["force-merge"], resolve: useAgent ? resolve : undefined,
        validateInputs() {
          if (JSON.stringify([...readCriteria()]) !== JSON.stringify([...criteria])) throw new Error("分支验收要求已变化");
          if (behavior && JSON.stringify(JSON.parse(readFileSync(path.resolve(workspace, flags.behavior!), "utf8"))) !== JSON.stringify(behavior)) {
            throw new Error("手工验收文件已变化");
          }
        },
      });
      console.log("队列验收完成，目标分支 " + into);
      return 0;
    }
    if (verifyCmd && !flags["force-merge"]) {
      console.log(NL + "合并前验证（" + verifyCmd + "）：");
      const verified = await verifyBranches(repoRoot, branches, verifyCmd);
      let bad = 0;
      for (const v of verified) {
        if (!v.ok) bad++;
        console.log("  " + (v.ok ? "PASS " : "FAIL ") + v.target.padEnd(26) + (v.ok ? "" : " — " + v.tail.split("\n").slice(-3).join(" ")));
      }
      if (bad) {
        console.error(NL + bad + " 个分支验证失败，已放弃合并（加 --force-merge 可强制合并）");
        return 1;
      }
    }

    await ensureExcludedOnce(repoRoot);
    // 普通 Git 客户端不会获取 Harness 的锁。验证期间有新提交时，旧结果不能用于新版本。
    if ([...revisions].some(([ref, revision]) => mergeRevision(repoRoot, ref) !== revision)) {
      console.error("分支版本在预检或验证期间已变化，请重新执行合并。");
      return 1;
    }
    const options = { into, branches, revisions, noFf: flags["no-ff"] };
    const res = useAgent
      ? await mergeBranchesAsync(repoRoot, {
          ...options,
          inspect,
          resolver: ({ branch }) => resolve(repoRoot, branch),
        })
      : mergeBranches(repoRoot, options);
    if (!res.ok) {
      console.error("合并失败：" + (res.error ?? ""));
      if (res.blocked) {
        console.error("冲突：" + res.blocked.files.join(", "));
        console.error("请用 git status 检查当前状态，人工核对 " + res.blocked.branch + " 与目标分支的改动和测试。");
      }
      if (res.merged.length) console.error("之前已合入的分支仍保留：" + res.merged.join(", "));
      return 1;
    }
    console.log(NL + "已合并 " + res.merged.length + " 个分支到 " + res.into + "：" + (res.merged.join(", ") || "(无需合并)"));

    // 合并后复验：逐树通过不等于合起来通过（语义冲突、接口不兼容都只在合并后暴露）
    if (verifyCmd) {
      console.log(NL + "合并后复验（" + verifyCmd + "）：");
      const after = await runVerify(repoRoot, verifyCmd);
      console.log("  " + (after.ok ? "PASS " : "FAIL ") + res.into + (after.ok ? "" : "\n" + after.tail.split("\n").slice(-8).map((l) => "        " + l).join("\n")));
      if (!after.ok) {
        console.error("合并后验证失败，已合并的提交仍在本地分支 " + res.into);
        return 1;
      }
    }
    return 0;
  }


  if (action === "verify") {
    const cmd = flags.cmd;
    if (!cmd || !positional.length) { console.log(usage()); return 2; }
    console.log("在工作树里跑：" + cmd);
    const results = await verifyBranches(repoRoot, positional, cmd);
    let bad = 0;
    for (const r of results) {
      if (!r.ok) bad++;
      console.log("  " + (r.ok ? "PASS " : "FAIL ") + r.target.padEnd(26) + String(r.ms + "ms").padStart(7) + (r.ok ? "" : "\n" + r.tail.split("\n").slice(-6).map((l) => "        " + l).join("\n")));
    }
    return bad ? 1 : 0;
  }

  if (action === "link" || action === "rebase") {
    const name = positional[0];
    if (!name) { console.log(usage()); return 2; }
    const items = await listWorktrees(repoRoot);
    const linked = items.filter(w => !w.isMain);
    const branch = name.startsWith("jys/") ? name : "jys/" + name;
    const exact = linked.find(w => w.branch === branch);
    const matches = exact ? [exact] : linked.filter(w => path.basename(w.path) === name);
    if (matches.length !== 1) {
      console.error(matches.length ? "工作树目录名有歧义：" + name : "找不到任务工作树：" + name);
      return 1;
    }
    const target = matches[0];
    if (action === "link") {
      const links = linkDependencies(repoRoot, target.path);
      for (const l of links) console.log("  " + l.name.padEnd(16) + l.status + (l.detail ? "  " + l.detail : ""));
      return links.some((l) => l.status === "error") ? 1 : 0;
    }
    const onto = flags.onto ?? currentBranch(repoRoot) ?? "main";
    const r = rebaseWorktree(target.path, onto);
    if (!r.ok) {
      console.error("rebase 失败：" + r.detail);
      if (r.files.length) console.error("冲突文件：" + r.files.join(", "));
      return 1;
    }
    console.log(target.branch + " 已 rebase 到 " + onto);
    return 0;
  }

  if (action === "conflicts") {
    const checkout = await repositoryRoot(workspace);
    if (!checkout) { console.error("无法确定当前工作树"); return 1; }
    const files = conflictedFiles(checkout);
    if (!files.length) { console.log("没有未解决的冲突"); return 0; }
    for (const f of files) console.log("  " + f);
    return 1;
  }
  if (action === "remove") {
    const target = positional[0];
    if (!target) { console.log(usage()); return 2; }
    const res = await removeWorktree(repoRoot, path.resolve(workspace, target), flags.force);
    if (!res.ok) { console.error("删除失败：" + res.error); return 1; }
    console.log("已删除 " + target);
    return 0;
  }

  if (action === "sessions") {
    // 每个工作树独立会话：列出各自最近的转录，确认隔离真的生效
    const items = await listWorktrees(repoRoot);
    for (const w of items) {
      const store = new SessionStore(path.join(w.path, ".harness", "sessions"));
      const ids = await store.ids();
      console.log(w.branch.padEnd(24) + ids.length + " 个会话" + (ids.length ? "（最新 " + ids[ids.length - 1] + "）" : ""));
    }
    return 0;
  }

  console.log(usage());
  return 2;
}

