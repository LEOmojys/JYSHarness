/** 只使用用户显式保存的本地分支验收条件。不会扫描会话或读取分支中的配置文件。 */
import { spawnSync } from "node:child_process";
import { mergeRevision } from "./worktreeMerge.ts";

const configKey = (branch: string) => "branch." + branch + ".jysRequirements";
const git = (cwd: string, args: string[]) => spawnSync("git", args, {
  cwd, encoding: "utf8", timeout: 10_000, maxBuffer: 32 * 1024, windowsHide: true,
});

export function validatedRequirements(input: unknown): string[] {
  if (!Array.isArray(input) || input.some(text => typeof text !== "string" || !text.trim())) {
    throw new Error("验收条件必须是非空字符串列表");
  }
  const items = [...new Set<string>(input.map(text => text.trim()))];
  if (Buffer.byteLength(JSON.stringify(items)) > 8192) throw new Error("验收条件合计不得超过 8 KiB");
  return items;
}

// 调用者持有仓库锁。Git 在删除分支时清理对应配置，移除工作树但保留分支时仍保留需求。
export function setBranchRequirements(root: string, branch: string, input: unknown): void {
  const requirements = validatedRequirements(input);
  const start = mergeRevision(root, "refs/heads/" + branch);
  if (!start || git(root, ["check-ref-format", "refs/heads/" + branch]).status !== 0) {
    throw new Error("请指定现有本地分支：" + branch);
  }
  const key = configKey(branch);
  const args = requirements.length
    ? ["--replace-all", key, JSON.stringify({ branch, start, requirements })]
    : ["--unset-all", key];
  const result = git(root, ["config", "--local", "--no-includes", ...args]);
  if (result.status !== 0 && !(!requirements.length && result.status === 5)) {
    throw new Error("无法保存本地分支验收条件：" + branch);
  }
}

export function branchRequirements(root: string, ref: string, revision: string): string[] {
  const branch = ref.replace(/^refs\/heads\//, "");
  if (git(root, ["check-ref-format", "refs/heads/" + branch]).status !== 0) return [];
  const current = mergeRevision(root, "refs/heads/" + branch);
  if (!current) return [];
  if (current !== revision) throw new Error("本地分支与预检版本不一致：" + branch);
  const result = git(root, ["config", "--local", "--no-includes", "--get-all", configKey(branch)]);
  if (result.status === 1 && !result.stderr) return [];
  if (result.status !== 0) throw new Error("无法读取本地验收条件：" + branch);
  try {
    const data = JSON.parse(result.stdout);
    if (data.branch === branch && typeof data.start === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.start) &&
        git(root, ["merge-base", "--is-ancestor", data.start, revision]).status === 0) {
      return validatedRequirements(data.requirements);
    }
  } catch { /* 配置损坏或存在多个值，不能忽略验收条件。 */ }
  throw new Error("分支验收条件已失效，请用 worktree requirements 重新绑定：" + branch);
}
