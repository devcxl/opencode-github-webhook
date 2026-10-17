import type { Logger } from "../log.ts";
import { runGit, runGitOrThrow } from "./git.ts";

/**
 * worktree 收尾检查：数出分支上发生了什么（提交、改动统计、未提交文件），并在 agent 忘了
 * 提交时替它补一个提交（design §7 W3）。
 */

export interface WorktreeState {
  /** 基于 base tip 之上的提交，最新在前（`git log --oneline base..HEAD`）。 */
  commits: string[];
  /** 一行 diff 统计，例如 "3 files changed, 40 insertions(+)"。 */
  changedFilesSummary: string;
  /** 未提交的路径，方便工具抢救 agent 忘了提交的工作。 */
  uncommitted: string[];
}

/** 这个分支上实际发生了什么：dry run 里打印的数字就来自这里。 */
export async function inspectWorktree(input: {
  path: string;
  baseSha: string;
  logger?: Logger;
}): Promise<WorktreeState> {
  const git = { cwd: input.path, logger: input.logger };
  const commits = (await runGitOrThrow(["log", "--oneline", `${input.baseSha}..HEAD`], git)).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const changedFilesSummary = (
    await runGitOrThrow(["diff", "--shortstat", input.baseSha, "HEAD"], git)
  ).stdout.trim();
  const uncommitted = (await runGitOrThrow(["status", "--porcelain"], git)).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  input.logger?.debug("工作区：worktree 状态已检查", {
    path: input.path,
    commits: commits.length,
    uncommitted: uncommitted.length,
    diffStat: changedFilesSummary || null,
  });
  return { commits, changedFilesSummary, uncommitted };
}

/**
 * 把 agent 没提交的改动提交掉。prompt 里是要求 agent 自己提交的；万一它忘了，把改动丢掉是最
 * 坏的结果，所以工具用自己拟的信息提交（design §7 W3：产物由代码拼装，不靠 agent 的自觉）。
 */
export async function commitWorktreeChanges(input: {
  path: string;
  message: string;
  logger?: Logger;
}): Promise<boolean> {
  const git = { cwd: input.path, logger: input.logger };
  const dirty = (await runGitOrThrow(["status", "--porcelain"], git)).stdout.trim();
  if (dirty.length === 0) {
    input.logger?.debug("工作区：没有未提交的改动", { path: input.path });
    return false;
  }

  await runGitOrThrow(["add", "-A"], git);
  const staged = await runGit(["diff", "--cached", "--quiet"], git);
  if (staged.code === 0) {
    // 没有暂存内容（例如改的全是被忽略的文件）
    input.logger?.debug("工作区：改动全被忽略，跳过提交", { path: input.path });
    return false;
  }

  await runGitOrThrow(
    [
      "-c",
      "user.name=opencode-github-webhook",
      "-c",
      "user.email=opencode-github-webhook@users.noreply.github.com",
      "commit",
      "-m",
      input.message,
    ],
    git,
  );
  input.logger?.info("工作区：已提交 agent 遗留的改动", { path: input.path, message: input.message });
  return true;
}
