/** 在分离工作树内按队列构造候选，只将已验证的完整提交链快进到当前分支。 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { alreadyMerged, checkReviewedTree, currentBranch, mergeDetached, mergeRevision, prepareMerge, type Resolution } from "./worktreeMerge.ts";
import { canonicalPath, runVerify, withRepoLock } from "./worktreeOps.ts";
import type { ContractCheck } from "./mergeContracts.ts";

interface QueueOptions {
  into: string;
  branches: string[];
  revisions: ReadonlyMap<string, string>;
  jobs: number;
  verify: string;
  precheck?: string;
  noFf?: boolean;
  force?: boolean;
  validateInputs: () => void;
  inspect?: ContractCheck;
  resolve?: (dir: string, branch: string) => Promise<Resolution>;
}

function git(dir: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd: dir, encoding: "utf8", stdio: "pipe", windowsHide: true, timeout: 120_000,
  }).trim();
}

async function locked<T>(root: string, work: () => T) {
  const result = await withRepoLock(root, work);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function assertSnapshot(root: string, opts: QueueOptions) {
  const state = prepareMerge(root, opts.into);
  if (state.error) throw new Error(state.error);
  if (mergeRevision(root, "HEAD") !== opts.revisions.get(opts.into)) throw new Error("目标分支版本已变化，请重新排队");
  for (const marker of ["rebase-apply", "rebase-merge", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "BISECT_START"]) {
    if (existsSync(path.join(root, ".git", marker))) throw new Error("请先完成当前 Git 操作：" + marker);
  }
  for (const [ref, id] of opts.revisions) {
    if (mergeRevision(root, ref) !== id) throw new Error("分支版本已变化，请重新排队：" + ref);
  }
  opts.validateInputs();
}

function stable(dir: string, commit: string, tree: string) {
  if (currentBranch(dir) || mergeRevision(dir, "HEAD") !== commit || !checkReviewedTree(dir, tree).ok) {
    throw new Error("隔离验证期间候选、暂存区或已跟踪文件发生变化");
  }
}

// Windows 下避免 Git 递归删除时误入依赖工具创建的目录联接。
function detachLinks(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) unlinkSync(child);
    else if (entry.isDirectory()) detachLinks(child);
  }
}

// 临时目录在仓库外，不复用主项目的 .env、node_modules 或未提交的文件。
async function checkout(root: string, revision: string) {
  const dir = canonicalPath(mkdtempSync(path.join(tmpdir(), "jys-candidate-")));
  try {
    await locked(root, () => git(root, "worktree", "add", "--detach", "--lock", "--reason", "JYSHarness verification", dir, revision));
  } catch (e) {
    try { rmdirSync(dir); } catch { console.error("请检查未完成的候选目录", dir); }
    throw e;
  }
  function assertOwner() {
    if (canonicalPath(dir) !== dir || canonicalPath(git(dir, "rev-parse", "--show-toplevel")) !== dir ||
        canonicalPath(path.resolve(dir, git(dir, "rev-parse", "--git-common-dir"))) !== canonicalPath(path.join(root, ".git"))) {
      throw new Error("候选工作树归属变化，停止清理：" + dir);
    }
  }
  return {
    dir,
    async remove() {
      if (process.platform === "win32") { assertOwner(); detachLinks(dir); }
      await locked(root, () => {
        assertOwner();
        git(root, "worktree", "remove", "--force", "--force", dir);
      });
    },
  };
}

/** 入口在读取目标分支前取得 merge-queue.lock，不跨越测试或模型调用持有 repo.lock。 */
export async function runMergeQueue(root: string, opts: QueueOptions) {
  if (![1, 2, 3].includes(opts.jobs) || !opts.verify.trim()) throw new Error("队列并发数或验证命令无效");
  const start = opts.revisions.get(opts.into)!;
  let tip = start;
  type Work = Awaited<ReturnType<typeof checkout>>;
  const batch = new AbortController();
  const pending: { work: Work; done: Promise<void> }[] = [];
  let anchor: Work | undefined;
  function checkFailure() { batch.signal.throwIfAborted(); }
  function fail(reason: unknown) {
    // 取消命令的退出码不能覆盖最先发现的失败。
    if (!batch.signal.aborted) batch.abort(reason instanceof Error ? reason : new Error(String(reason)));
  }

  async function verify(dir: string, command: string, label: string) {
    checkFailure();
    const result = await runVerify(dir, command, undefined, path.basename(dir), batch.signal);
    if (batch.signal.aborted && result.tail === "验证已取消") console.log(label + " 已取消");
    checkFailure();
    if (!result.ok) throw new Error(label + " 验证失败：" + result.tail.slice(-1200));
  }

  async function test(dir: string, commit: string, label: string, reviewed?: string) {
    const tree = git(dir, "rev-parse", commit + "^{tree}");
    stable(dir, commit, tree);
    if (reviewed && reviewed !== tree) throw new Error("冲突提交与审查树不一致");
    await verify(dir, opts.verify, label);
    stable(dir, commit, tree);
    console.log(label + " 验证通过 " + commit.slice(0, 12));
  }

  async function drain() {
    const { work, done } = pending.shift()!;
    await done;
    // 保留最新候选的 HEAD 引用，直到下一棵工作树接手或发布结束。
    if (pending.length) await work.remove();
    else anchor = work;
    checkFailure();
  }

  async function testSource(revision: string, branch: string) {
    const source = await checkout(root, revision);
    try { await test(source.dir, revision, branch); }
    catch (e) { fail(e); throw e; }
    finally { await source.remove(); }
    checkFailure();
  }

  await locked(root, () => assertSnapshot(root, opts));
  try {
    for (const branch of opts.branches) {
      // 同步 Git 操作期间子进程可能已经退出。先让事件循环收取结果。
      await setImmediate();
      checkFailure();
      const revision = opts.revisions.get(branch)!;
      if (alreadyMerged(root, tip, revision)) continue;
      if (pending.length >= opts.jobs) await drain();
      // 快进时来源与候选是同一提交，只在最终 checkout 跑一次。
      const fastForward = !opts.noFf && alreadyMerged(root, revision, tip);
      if (!opts.force && !fastForward) await testSource(revision, branch);
      const work = await checkout(root, tip);
      let handedOff = false;
      try {
        if (anchor) { await anchor.remove(); anchor = undefined; }
        checkFailure();
        const next = await mergeDetached(work.dir, tip, branch, revision, !!opts.noFf,
          opts.resolve ? async () => {
            // 合并含有所有前序提交。一旦前序失败，当前冲突的生成、编辑、审查都没有发布价值。
            await Promise.all(pending.map(item => item.done));
            checkFailure();
            await locked(root, () => assertSnapshot(root, opts));
            checkFailure();
            return opts.resolve!(work.dir, branch);
          } : undefined);
        checkFailure();
        // 本地 merge.ff=false 可能把可快进的合并变成一个新提交。
        if (fastForward && next.tip !== revision && !opts.force) await testSource(revision, branch);
        if (next.tip !== revision) opts.inspect?.(tip, revision, next.tip);
        tip = next.tip;
        if (opts.precheck) {
          // 快检必须先通过，才能启动本候选的完整验证及后续推测任务。
          const tree = git(work.dir, "rev-parse", tip + "^{tree}");
          stable(work.dir, tip, tree);
          await verify(work.dir, opts.precheck, "快速检查 " + branch);
          stable(work.dir, tip, tree);
        }
        // 下一个候选基于这个确切的提交，不再针对旧 main 构造独立合并。
        const done = test(work.dir, tip, "合并 " + branch, next.reviewed).catch(fail);
        pending.push({ work, done });
        handedOff = true;
      } catch (e) {
        fail(e);
        throw e;
      } finally {
        if (!handedOff) await work.remove();
      }
    }
    while (pending.length) await drain();
    if (start === tip) return;
    if (!anchor || !alreadyMerged(root, tip, start)) throw new Error("缺少最终候选验证");
    const final = anchor;
    await locked(root, () => {
      assertSnapshot(root, opts);
      stable(final.dir, tip, git(root, "rev-parse", tip + "^{tree}"));
      git(root, "merge", "--ff-only", "--no-overwrite-ignore", "--no-edit", tip);
      if (mergeRevision(root, "HEAD") !== tip || currentBranch(root) !== opts.into) throw new Error("目标分支更新后状态异常，请检查 Git 状态");
    });
  } catch (e) {
    fail(e);
    throw batch.signal.reason;
  } finally {
    // 前序失败也必须等待已启动任务回收，不能遗留后台验证。
    await Promise.all(pending.map(item => item.done));
    const remaining = pending.map(item => item.work);
    if (anchor) remaining.push(anchor);
    const cleanup = await Promise.allSettled(remaining.map(work => work.remove()));
    for (const result of cleanup) if (result.status === "rejected") throw result.reason;
  }
}
