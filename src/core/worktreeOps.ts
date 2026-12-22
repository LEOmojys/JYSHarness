/**
 * 并行任务平台的运行期能力：验证、依赖共享、rebase、冲突解决、仓库锁。
 *
 * 与 worktreeMerge.ts 的分工：那边只做"能不能合、怎么合"，这里负责"合之前/合之中/合之后"的配套。
 * 五项各自解决一个真实问题：
 *   1. verify  —— 只合并不跑测试，等于把回归直接合进主干；
 *   2. resolve —— 冲突一律人工，多任务并行时这是主要瓶颈；
 *   3. link    —— 每个工作树各装一份 node_modules，磁盘 ×N；
 *   4. rebase  —— base 漂移后 diff 越来越大，越晚合越痛；
 *   5. lock    —— 两个进程同时 worktree add/merge 会撞 index.lock。
 */
import { spawn, spawnSync } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { memoryPressure } from "../sandbox/resources.ts";

const git = (cwd: string, args: string[], timeout = 180_000) =>
  spawnSync("git", args, { cwd, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024 });

// ---------------------------------------------------------------- 仓库锁

export interface LockOptions {
  /** 拿不到锁时最多等多久（毫秒），默认 30s */
  waitMs?: number;
  /** 轮询间隔，默认 100ms */
  pollMs?: number;
}

/**
 * 判断一把锁是否已经失效。
 *
 * owner-dead  持有者 pid 不在进程表里（崩溃残留）→ 可立即回收
 * too-old     pid 无效且超过 10 分钟 → 回收
 */
function staleReason(file: string): "owner-dead" | "too-old" | "live" {
  const STALE_MS = 10 * 60_000;
  let pid = 0;
  try {
    pid = Number(readFileSync(file, "utf8").trim());
  } catch (err) {
    // 编程错误（忘了 import、传错参数）必须炸出来，不能被当成"锁还活着"静默降级。
    // 实测踩过：readFileSync 没导入 → ReferenceError 被这里吞掉 → 陈旧锁永远回收不了。
    if (err instanceof ReferenceError || err instanceof TypeError) throw err;
    return "live";
  }
  if (Number.isInteger(pid) && pid > 0) {
    // 同 pid 只可能是"上一次运行崩溃留下的"（本进程持有的锁在进程内排队阶段就挡住了），
    // 所以按陈旧处理，而不是让用户等到 mtime 过期。
    if (pid === process.pid) return "owner-dead";
    try {
      process.kill(pid, 0);
      return "live";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      // ESRCH = 进程不存在；EPERM = 存在但没权限（仍然算活着）
      return code === "ESRCH" ? "owner-dead" : "live";
    }
  }
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat && Date.now() - stat.mtimeMs > STALE_MS ? "too-old" : "live";
}

// 同一进程按仓库排队。异步调用链单独跟踪，避免持锁任务排在自己后面。
const inProcChains = new Map<string, Promise<unknown>>();
const lockContext = new AsyncLocalStorage<{ key: string; active: boolean }>();

/**
 * 排队拿到"进程内通行证"后执行 fn。
 *
 * 返回里用 `ran` 而不是 `ok`：fn 自己可能返回 {ok:false}（文件锁失败），
 * 如果这里也用 ok，外层就会包成 {ok:true, value:{ok:false}} —— 调用方看到 ok:true
 * 会以为拿到锁了（实测出现过，等于静默跳过互斥）。
 */
async function withInProcessLock<T>(
  key: string,
  waitMs: number,
  deadline: number,
  fn: () => Promise<T>,
): Promise<{ ran: true; value: T } | { ran: false; error: string }> {
  const queued = inProcChains.get(key);
  const prev = queued ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const mine = prev.then(() => gate);
  inProcChains.set(key, mine);

  // 等待也要受 waitMs 约束：调用方说"最多等 80ms"，就不能在进程内悄悄等 400ms。
  let timer: NodeJS.Timeout | undefined;
  const acquired = await Promise.race([
    prev.then(() => !queued || performance.now() < deadline),
    new Promise<boolean>((res) => {
      timer = setTimeout(() => res(false), waitMs);
    }),
  ]);
  if (timer) clearTimeout(timer);

  if (!acquired) {
    release();
    // A timed-out ticket remains behind its predecessor until the holder releases.
    void mine.then(() => {
      if (inProcChains.get(key) === mine) inProcChains.delete(key);
    });
    return { ran: false, error: "仓库被另一个操作占用（本进程排队超时 " + waitMs + "ms）：" + key };
  }
  try {
    return { ran: true, value: await fn() };
  } finally {
    release();
    // 队尾已经排空就清掉，避免长跑进程里 Map 无限增长
    if (inProcChains.get(key) === mine) inProcChains.delete(key);
  }
}

export async function withRepoLock<T>(
  repoRoot: string,
  fn: () => Promise<T> | T,
  opts: LockOptions = {},
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  return withNamedLock(repoRoot, "repo.lock", fn, opts);
}

/** 队列只串行化隔离合并请求。顺序固定为先队列、后短时仓库锁。 */
export function withMergeQueue<T>(repoRoot: string, fn: () => Promise<T>, opts: LockOptions = {}) {
  return withNamedLock(repoRoot, "merge-queue.lock", fn, { waitMs: 600_000, ...opts });
}

async function withNamedLock<T>(
  repoRoot: string, name: "repo.lock" | "merge-queue.lock", fn: () => Promise<T> | T, opts: LockOptions,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const canonical = canonicalPath(repoRoot);
  const normalized = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  const key = name === "repo.lock" ? normalized : "!" + normalized;
  const parent = lockContext.getStore();
  if (parent?.active && key <= parent.key) {
    return { ok: false, error: (key === parent.key ? "不能重复获取同一仓库锁" : "嵌套仓库锁必须按路径升序获取") + "：" + key };
  }
  const waitMs = Math.max(0, opts.waitMs ?? 30_000);
  const deadline = performance.now() + waitMs;
  const file = path.join(canonical, ".harness", name);
  const res = await withInProcessLock(key, waitMs, deadline, () => withFileLock(file, async () => {
    const owner = { key, active: true };
    try {
      return await lockContext.run(owner, fn);
    } finally {
      owner.active = false;
    }
  }, deadline, opts.pollMs ?? 100));
  // 原样透传文件锁的结果，避免双层包裹把 ok:false 洗成 ok:true
  return res.ran ? res.value : { ok: false, error: res.error };
}

async function withFileLock<T>(
  file: string,
  fn: () => Promise<T> | T,
  deadline: number,
  pollMs: number,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  mkdirSync(path.dirname(file), { recursive: true });
  // 两层等待共用一个截止时间。只限制等待，绝不强行解开仍在执行的操作。
  const busy = { ok: false, error: "仓库被另一个操作占用：" + file } as const;
  let first = true;
  for (;;) {
    if (!first && performance.now() >= deadline) return busy;
    first = false;
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      break;
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) {
        return { ok: false, error: "无法创建仓库锁：" + file + "：" + String(err) };
      }
      /**
       * 陈旧锁回收。两种情形：
       *   1. 持有者进程已经不存在（崩溃/被杀）→ **立即**回收；
       *   2. 锁文件存在但 pid 读不出来（极端竞态）→ 按 mtime 超过 10 分钟回收。
       * 只按 mtime 判的话，崩溃一次就要等满 10 分钟，实测用户会以为"卡死了"。
       */
      if (staleReason(file) !== "live" && reclaimStaleLock(file)) continue;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return busy;
      await new Promise((r) => setTimeout(r, Math.min(remaining, Math.max(1, pollMs))));
    }
  }
  try {
    return { ok: true, value: await fn() };
  } finally {
    // 锁被外部移除或替换时，不要误删新持有者的锁。
    try {
      if (readFileSync(file, "utf8") === String(process.pid)) rmSync(file, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

// 两个进程可能同时看到同一把旧锁。串行化回收并重新检查，防止后者误删新锁。
function reclaimStaleLock(file: string, depth = 0): boolean {
  const guard = file + ".reap";
  try {
    writeFileSync(guard, String(process.pid), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      // 回收进程也可能意外退出。用独立的下一层锁保护旧回收锁的清理。
      if (depth < 2 && staleReason(guard) !== "live") reclaimStaleLock(guard, depth + 1);
      return false;
    }
    throw err;
  }
  try {
    if (staleReason(file) === "live") return false;
    rmSync(file, { force: true });
    return true;
  } finally {
    rmSync(guard, { force: true });
  }
}

// ---------------------------------------------------------------- 验证

export interface VerifyResult {
  target: string;
  ok: boolean;
  code: number | null;
  ms: number;
  /** 输出尾部，失败时用来解释原因 */
  tail: string;
}

/** 在指定目录跑一条命令（验证用）。命令走 shell，便于 "npm test"、"pytest -q" 这类写法。 */
export function runVerify(dir: string, command: string, timeoutMs = 600_000, taskId?: string, signal?: AbortSignal): Promise<VerifyResult> {
  const started = Date.now();
  if (signal?.aborted) return Promise.resolve({ target: dir, ok: false, code: null, ms: 0, tail: "验证已取消" });
  const pressure = memoryPressure();
  if (pressure) return Promise.resolve({ target: dir, ok: false, code: null, ms: 0, tail: pressure + "，验证未启动，请释放内存后重试。" });
  return new Promise((resolve) => {
    const child = spawn(command, { cwd: dir, shell: true, windowsHide: true, detached: process.platform !== "win32",
      env: taskId ? { ...process.env, JYS_TASK_ID: taskId } : process.env });
    let out = "";
    const push = (d: Buffer) => {
      out += d.toString("utf8");
      if (out.length > 200_000) out = out.slice(-100_000);
    };
    child.stdout.on("data", push);
    child.stderr.on("data", push);
    let stopped: "timeout" | "cancelled" | undefined;
    let killing: Promise<void> | undefined;
    function stop(reason: "timeout" | "cancelled") {
      if (stopped || !child.pid) return;
      stopped = reason;
      if (process.platform === "win32") {
        // Kill descendants while the shell still owns the tree.
        if (child.exitCode !== null || child.signalCode !== null) return;
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10000 });
        killing = new Promise<void>(done => {
          killer.once("error", () => { child.kill("SIGKILL"); done(); });
          killer.once("close", code => { if (code !== 0) child.kill("SIGKILL"); done(); });
        });
      } else {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    }
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const cancel = () => stop("cancelled");
    signal?.addEventListener("abort", cancel, { once: true });
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
    child.on("error", (err) => {
      cleanup();
      resolve({ target: dir, ok: false, code: null, ms: Date.now() - started, tail: "spawn error: " + err.message });
    });
    child.on("close", async (code) => {
      cleanup();
      await killing;
      const output = out.trim().split(/\r?\n/).slice(-25).join("\n");
      resolve({ target: dir, ok: !stopped && code === 0, code: stopped === "timeout" ? 124 : stopped ? null : code, ms: Date.now() - started,
        tail: stopped === "timeout" ? `${output}\n验证超时（${timeoutMs} ms）`.trim() : stopped ? "验证已取消" : output });
    });
  });
}

/**
 * 分支 → 工作树路径（工作树之外的提交没有独立目录，无法验证）。
 *
 * 路径必须 normalize：git 在 Windows 上输出正斜杠（C:/Users/...），而 path.join 给反斜杠，
 * 直接比较字符串会永远不相等 —— 实测这条让"按分支找目录"静默失效。
 */
export function canonicalPath(p: string): string {
  try {
    // Windows 上 git 可能给 8.3 短名（PROGRA~1），path.join 给长名（Program Files）——
    // 字符串比较会永远不等。realpathSync.native 拿到文件系统真实路径，两边才对得上。
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

export function branchPaths(repoRoot: string): Map<string, string> {
  const map = new Map<string, string>();
  const r = git(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
  let current: string | null = null;
  for (const line of String(r.stdout ?? "").split("\0")) {
    if (line.startsWith("worktree ")) current = canonicalPath(line.slice("worktree ".length));
    else if (line.startsWith("branch ") && current) {
      map.set(line.slice("branch ".length).trim().replace(/^refs\/heads\//, ""), current);
    }
  }
  return map;
}

/** 逐个在工作树里跑验证命令；不在工作树里的分支直接标为跳过。 */
export async function verifyBranches(
  repoRoot: string,
  branches: string[],
  command: string,
  timeoutMs?: number,
): Promise<VerifyResult[]> {
  const map = branchPaths(repoRoot);
  const out: VerifyResult[] = [];
  for (const branch of branches) {
    const dir = map.get(branch);
    if (!dir) {
      out.push({ target: branch, ok: false, code: null, ms: 0, tail: "没有对应工作树目录（分支未在 worktree 中检出），跳过验证" });
      continue;
    }
    out.push(await runVerify(dir, command, timeoutMs));
  }
  return out;
}

// ---------------------------------------------------------------- 依赖共享

/** 默认共享的依赖目录（按团队常见布局）。 */
export const SHARED_DEPS = ["node_modules", ".venv", "venv", "vendor", ".pnpm-store"];

export interface LinkResult {
  name: string;
  status: "linked" | "already" | "missing-in-source" | "exists-in-target" | "error";
  detail?: string;
}

/**
 * 把主仓库的依赖目录链接进工作树，避免每个任务各装一份（磁盘 ×N）。
 *
 * Windows 上用 **junction**（目录符号链接需要管理员权限，junction 不需要）；其它平台用 symlink。
 * 只链接"主仓库有、工作树没有"的项，绝不覆盖工作树里已有的内容。
 */
export function linkDependencies(repoRoot: string, worktreePath: string, names: string[] = SHARED_DEPS): LinkResult[] {
  const out: LinkResult[] = [];
  for (const name of names) {
    const src = path.join(repoRoot, name);
    const dst = path.join(worktreePath, name);
    if (!existsSync(src)) {
      out.push({ name, status: "missing-in-source" });
      continue;
    }
    if (existsSync(dst)) {
      out.push({ name, status: "exists-in-target" });
      continue;
    }
    try {
      symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
      out.push({ name, status: "linked", detail: src });
    } catch (err) {
      out.push({ name, status: "error", detail: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- rebase

export interface RebaseResult {
  ok: boolean;
  /** 冲突文件（rebase 已回滚） */
  files: string[];
  detail: string;
}

/**
 * 把任务分支 rebase 到目标分支上（解决 base 漂移）。
 *
 * 冲突时立刻 `rebase --abort`：留下半 rebase 状态会让人分不清"现在是哪个分支"。
 */
export function rebaseWorktree(worktreePath: string, onto: string): RebaseResult {
  const gitDir = git(worktreePath, ["rev-parse", "--absolute-git-dir"]);
  if (gitDir.status !== 0) return { ok: false, files: [], detail: "读取工作树失败，可能不是 git 工作树" };
  const stateDir = gitDir.stdout.trimEnd();
  if (["rebase-merge", "rebase-apply"].some((name) => existsSync(path.join(stateDir, name)))) {
    return { ok: false, files: conflictedFiles(worktreePath), detail: "工作树已有进行中的 rebase 或 am，请先完成当前操作" };
  }
  const r = git(worktreePath, ["rebase", "--", onto]);
  if (r.status === 0) return { ok: true, files: [], detail: "已 rebase 到 " + onto };
  const files = conflictedFiles(worktreePath);
  git(worktreePath, ["rebase", "--abort"]);
  return { ok: false, files, detail: String(r.stderr ?? "").trim().slice(0, 300) || "rebase 失败" };
}

// ---------------------------------------------------------------- 冲突解决

export type ConflictResolver = (ctx: { repoRoot: string; files: string[]; branch: string }) => Promise<{ ok: boolean; message?: string }>;

/** 当前未解决的冲突文件。 */
export function conflictedFiles(repoRoot: string): string[] {
  const r = git(repoRoot, ["diff", "--name-only", "--diff-filter=U", "-z"]);
  return String(r.stdout ?? "").split("\0").filter(Boolean);
}

/**
 * 停在冲突现场，交给 resolver（通常是一个 agent）去解，解完校验再提交。
 *
 * 为什么不直接 --abort：多任务并行时人工逐个解冲突是主要瓶颈。但也不盲信 resolver ——
 * 它说"解决了"不算数，必须**再次检查索引里是否还有冲突标记**，仍有冲突就不提交。
 */
export async function resolveAndCommit(
  repoRoot: string,
  branch: string,
  resolver: ConflictResolver,
): Promise<{ ok: boolean; detail: string; files: string[] }> {
  const files = conflictedFiles(repoRoot);
  if (!files.length) return { ok: false, detail: "当前没有冲突可解决", files: [] };

  let resolved: { ok: boolean; message?: string };
  try {
    resolved = await resolver({ repoRoot, files, branch });
  } catch (err) {
    resolved = { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  if (!resolved.ok) {
    git(repoRoot, ["merge", "--abort"]);
    return { ok: false, detail: "解决失败，已回滚：" + (resolved.message ?? ""), files };
  }

  const still = conflictedFiles(repoRoot);
  if (still.length) {
    git(repoRoot, ["merge", "--abort"]);
    return { ok: false, detail: "resolver 声称已解决，但仍有冲突文件：" + still.join(", "), files: still };
  }

  const commit = git(repoRoot, ["commit", "--no-verify", "-m", "merge " + branch + "（冲突已解决）"]);
  if (commit.status !== 0) {
    const msg = String(commit.stderr ?? "").trim();
    // 冲突解决成"保持原样"时可能没有差异可提交，这不算失败
    if (/nothing to commit/i.test(msg)) return { ok: true, detail: "冲突解决后无差异（等同于取目标分支版本）", files };
    git(repoRoot, ["merge", "--abort"]);
    return { ok: false, detail: "提交合并失败：" + msg.slice(0, 200), files };
  }
  return { ok: true, detail: "冲突已解决并提交", files };
}
