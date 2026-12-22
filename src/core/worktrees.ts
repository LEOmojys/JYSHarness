/**
 * Git worktree management: one task = one worktree = one isolated session.
 *
 * Sessions live under <workspace>/.harness/sessions, so giving each task its own
 * worktree isolates transcripts, rules and checkpoints for free.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, lstatSync, readlinkSync, unlinkSync, symlinkSync } from "node:fs";
import path from "node:path";
import { canonicalPath, SHARED_DEPS, withRepoLock } from "./worktreeOps.ts";
import { branchRequirements, setBranchRequirements, validatedRequirements } from "./worktreeRequirements.ts";
import { mergeRevision } from "./worktreeMerge.ts";

export interface WorktreeInfo {
  path: string;
  branch: string;
  head?: string;
  /** The original checkout; cannot be removed. */
  isMain: boolean;
  /** Sessions stored under this worktree (filled by the server). */
  sessions?: number;
  /** Uncommitted / untracked entries（删除前的风险提示）。 */
  dirty?: number;
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function git(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd, windowsHide: true, timeout: 180_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", () => resolve({ code: 127, stdout: "", stderr: "git not found" }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** Repo root of a workspace, or null when it is not inside a git repo. */
export async function repositoryRoot(dir: string): Promise<string | null> {
  const res = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (res.code !== 0) return null;
  const root = res.stdout.trim();
  return root ? path.resolve(root) : null;
}

/**
 * The *main* checkout's root. Inside a linked worktree, --show-toplevel returns
 * the worktree itself, so resolved worktree paths looked like "main" and
 * removal was refused. --git-common-dir always points at the primary .git.
 */
export async function mainRepositoryRoot(dir: string): Promise<string | null> {
  const res = await git(dir, ["rev-parse", "--git-common-dir"]);
  if (res.code !== 0) return null;
  const common = path.resolve(dir, res.stdout.trim());
  return path.basename(common) === ".git" ? path.dirname(common) : common;
}

/** Parse `git worktree list --porcelain`. */
export async function listWorktrees(repoRoot: string): Promise<WorktreeInfo[]> {
  // 老版本建的仓库只排除了 .harness/worktrees/，列一次就顺手补齐（每个仓库只做一次）。
  await ensureExcludedOnce(repoRoot);
  const res = await git(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
  if (res.code !== 0) return [];
  const out: WorktreeInfo[] = [];
  let current: Partial<WorktreeInfo> | null = null;
  const flush = () => {
    if (!current || !current.path) return;
    out.push({
      path: current.path,
      branch: current.branch || "(detached)",
      head: current.head,
      isMain: out.length === 0,
    });
    current = null;
  };
  for (const line of res.stdout.split("\0")) {
    if (!line) {
      flush();
      continue;
    }
    const [key, ...rest] = line.split(" ");
    const value = rest.join(" ");
    if (key === "worktree") {
      flush();
      current = { path: path.resolve(value) };
    } else if (current && key === "HEAD") current.head = value;
    else if (current && key === "branch") current.branch = value.replace(/^refs\/heads\//, "");
  }
  flush();
  // 限制同时启动的 git status 数量，大仓库有几十棵工作树时也不会瞬间占满进程。
  let next = 0;
  async function collectStatus() {
    while (next < out.length) {
      const w = out[next++];
      if (!existsSync(w.path)) {
        w.dirty = 0;
        continue;
      }
      const st = await git(w.path, ["--no-optional-locks", "status", "--porcelain"]);
      if (st.code === 0) w.dirty = st.stdout.split("\n").filter((l) => l.trim()).length;
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, out.length) }, collectStatus));
  return out;
}

export function validateWorktreeName(name: string): string | null {
  const n = name.trim();
  if (!n) return "名字不能为空";
  if (!/^[a-zA-Z0-9._-]+$/.test(n)) return "只能包含字母、数字、点、下划线、连字符";
  // "." 与 ".." 能通过上面的字符集，但它们是路径片段：拼进 .harness/worktrees/ 之后
  // 会指向 .harness 本身（实测 create 只是"碰巧"被 existsSync 挡住，没挡住的话就是路径穿越）。
  if (n === "." || n === "..") return "名字不能是 . 或 ..";
  // 纯点号（"..."）同样没有意义，且在某些文件系统上行为不确定
  if (/^\.+$/.test(n)) return "名字不能只有点";
  return null;
}

/**
 * Keep harness runtime data out of `git status` without touching tracked files.
 *
 * 两个坑（都已修）：
 *   1. 只排除 .harness/worktrees/ 不够 —— .harness/sessions/ 每次跑都会变成未跟踪文件；
 *   2. 在工作树里，.git 是一个文件（gitdir: ...），拼 .git/info/exclude 永远找不到 ——
 *      必须用 `git rev-parse --git-path info/exclude` 让 git 自己算。
 */
async function ensureExcluded(repoRoot: string): Promise<void> {
  try {
    const res = await git(repoRoot, ["rev-parse", "--git-path", "info/exclude"]);
    if (res.code !== 0) return;
    const file = path.resolve(repoRoot, res.stdout.trim());
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (current.split(/\r?\n/).some((line) => line.trim() === ".harness/")) return;
    // 清掉旧版本写进去的窄规则，避免同一目录两条规则互相矛盾。
    const cleaned = current.replace(/^\.harness\/worktrees\/?\s*\r?\n/gm, "");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, cleaned + (cleaned.endsWith("\n") || cleaned === "" ? "" : "\n") + ".harness/\n", "utf8");
  } catch {
    /* best effort: an unexcluded data dir is cosmetic */
  }
}

const excludeChecked = new Set<string>();
export async function ensureExcludedOnce(repoRoot: string): Promise<void> {
  const key = path.resolve(repoRoot);
  if (excludeChecked.has(key)) return;
  excludeChecked.add(key);
  await ensureExcluded(repoRoot);
}

type CreatedWorktree = { ok: true; path: string; branch: string; copied: string[] } | { ok: false; error: string };

export async function createWorktree(repoRoot: string, name: string, base?: string, requirements: string[] = []): Promise<CreatedWorktree> {
  const locked = await withRepoLock(repoRoot, async (): Promise<CreatedWorktree> => {
    let created: CreatedWorktree | undefined;
    try {
      let items = validatedRequirements(requirements);
      if (items.length && !validateWorktreeName(name)) {
        const branch = "jys/" + name.trim();
        const head = mergeRevision(repoRoot, "refs/heads/" + branch);
        if (head) items = validatedRequirements([...branchRequirements(repoRoot, branch, head), ...items]);
      }
      created = await createLocked(repoRoot, name, base);
      if (created.ok && items.length) setBranchRequirements(repoRoot, created.branch, items);
      return created;
    } catch (err) {
      const prefix = created?.ok ? "已创建 " + created.path + "，但需求未保存。请用 worktree requirements 补录。" : "";
      return { ok: false, error: prefix + (err instanceof Error ? err.message : String(err)) };
    }
  });
  return locked.ok ? locked.value : locked;
}

async function createLocked(
  repoRoot: string,
  name: string,
  base?: string,
): Promise<CreatedWorktree> {
  const problem = validateWorktreeName(name);
  if (problem) return { ok: false, error: problem };
  const branch = "jys/" + name.trim();
  const target = path.join(repoRoot, ".harness", "worktrees", name.trim());
  if (existsSync(target)) return { ok: false, error: "目录已存在：" + target };

  await ensureExcluded(repoRoot);
  mkdirSync(path.dirname(target), { recursive: true });

  /**
   * 分支已存在时**复用它**，而不是报错。
   *
   * 场景：工作树目录被手工删掉（或磁盘清理），但 jys/<name> 分支还在 —— 直接 -b 会失败
   * "a branch named 'jys/x' already exists"（实测）。而用户的意图显然是"把这个工作树找回来"，
   * 那条分支上往往就有之前的提交，重建后正好接上。想要全新分支就自己删分支，或用别的名字。
   */
  const exists = await git(repoRoot, ["rev-parse", "--verify", "--quiet", "refs/heads/" + branch]);
  const branchExists = exists.code === 0;
  const args = branchExists ? ["worktree", "add", target, branch] : ["worktree", "add", "-b", branch, target, base ?? "HEAD"];
  const res = await git(repoRoot, args);
  if (res.code !== 0) {
    const msg = (res.stderr || res.stdout).trim();
    // git 里仍有残留元数据（目录被删但没 prune）时，先 prune 再试一次
    if (/already registered|is a missing but already registered/i.test(msg)) {
      await git(repoRoot, ["worktree", "prune"]);
      const retry = await git(repoRoot, args);
      if (retry.code === 0) return { ok: true, path: target, branch, copied: copyLocalConfig(repoRoot, target) };
    }
    return { ok: false, error: msg || "git worktree add 失败" };
  }
  return { ok: true, path: target, branch, copied: copyLocalConfig(repoRoot, target) };
}

/** 新工作树默认是"干净检出"，跑不起来通常是因为缺少本地未跟踪的配置。 */
export const LOCAL_CONFIG_FILES = [".env", ".env.local", ".env.development", ".env.test"];

function copyLocalConfig(repoRoot: string, target: string): string[] {
  const copied: string[] = [];
  for (const rel of LOCAL_CONFIG_FILES) {
    const src = path.join(repoRoot, rel);
    const dst = path.join(target, rel);
    try {
      if (existsSync(src) && !existsSync(dst)) {
        copyFileSync(src, dst);
        copied.push(rel);
      }
    } catch (err) {
      // 没权限只警告；但别让编程错误（比如忘了 import）静默变成"什么都没复制"。
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ReferenceError || err instanceof TypeError) throw err;
      process.emitWarning("跳过复制 " + rel + "：" + msg);
    }
  }
  return copied;
}

export async function removeWorktree(
  repoRoot: string,
  worktreePath: string,
  force = false,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const locked = await withRepoLock(repoRoot, () => removeLocked(repoRoot, worktreePath, force));
  return locked.ok ? locked.value : locked;
}

async function removeLocked(repoRoot: string, worktreePath: string, force: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  const abs = path.resolve(worktreePath);
  const root = path.resolve(repoRoot);
  const checkout = canonicalPath(abs);
  // Check Git's actual registrations before touching links in the supplied directory.
  const listing = await git(root, ["worktree", "list", "--porcelain", "-z"]);
  if (listing.code !== 0) return { ok: false, error: listing.stderr || "读取工作树列表失败" };
  const paths = listing.stdout.split("\0").filter(field => field.startsWith("worktree "))
    .map(field => canonicalPath(field.slice("worktree ".length)));
  if (paths[0] && path.relative(paths[0], checkout) === "") return { ok: false, error: "不能删除主工作树" };
  if (!paths.some(dir => path.relative(dir, checkout) === "")) return { ok: false, error: "路径不是已登记的工作树" };

  // Git for Windows may traverse a junction during recursive removal. Unlink
  // the shared dependency entries first, including links made by older versions.
  if (!force) {
    const status = await git(checkout, ["status", "--porcelain", "--untracked-files=normal"]);
    if (status.code !== 0 || status.stdout.trim()) return { ok: false, error: status.stderr.trim() || "工作树含未提交或未跟踪的改动" };
  }
  const detached: { file: string; target: string }[] = [];
  try {
    for (const name of SHARED_DEPS) {
      const file = path.join(checkout, name);
      if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
      const target = readlinkSync(file);
      unlinkSync(file);
      detached.push({ file, target });
    }
    const args = ["worktree", "remove", ...(force ? ["--force"] : []), "--", checkout];
    const res = await git(root, args);
    if (res.code !== 0) throw new Error((res.stderr || res.stdout).trim() || "删除失败");
  } catch (err) {
    const errors = [err instanceof Error ? err.message : String(err)];
    for (const { file, target } of detached) {
      try { symlinkSync(target, file, process.platform === "win32" ? "junction" : "dir"); }
      catch (restoreError) { errors.push(`恢复链接 ${file} 失败：${restoreError}`); }
    }
    return { ok: false, error: errors.join("\n") };
  }
  // 清掉已失效的 worktree 元数据（目录被手动删掉时 git 会一直记着）。
  await git(root, ["worktree", "prune"]);
  return { ok: true };
}
