import type { Logger } from "../log.ts";
import { runGit, runGitOrThrow } from "./git.ts";
import { sourceRepoFor } from "./provision.ts";

/**
 * 把 implement 作业的分支推到远端（design §8.4）：只推我们自己的 `gh-bot/*` 分支，
 * 绝不 force，也绝不碰 base 分支。
 */

/** 推一个分支所需的输入。 */
export interface PushBranchInput {
  repo: string;
  branch: string;
  remoteUrl: string;
  token: string;
  localPath?: string;
  worktreesRoot: string;
  logger: Logger;
  timeoutMs?: number;
}

export interface PushBranchResult {
  /** 这次调用是否新建了远端分支；已存在过则为 false。 */
  pushed: boolean;
  remoteUrl: string;
}

/**
 * 发布一个分支。两条刻意的限制（design §8.4）：
 *
 * - **绝不 force**：远端已存在同名但内容不同的分支时，push 会被拒绝，什么也不发布——那个分支
 *   可能已经被人接手，为了塞进我们的版本而弄丢他们的工作是绝不能接受的；
 * - base 分支永远不作为推送目标，且只用我们自己的 `gh-bot/...` 命名空间。
 */
export async function pushBranch(input: PushBranchInput): Promise<PushBranchResult> {
  const sourceRepo = sourceRepoFor({
    repo: input.repo,
    worktreesRoot: input.worktreesRoot,
    ...(input.localPath ? { localPath: input.localPath } : {}),
  });
  const git = { cwd: sourceRepo, token: input.token, logger: input.logger, timeoutMs: input.timeoutMs };

  const refspec = `refs/heads/${input.branch}:refs/heads/${input.branch}`;
  const existing = await runGitOrThrow(["ls-remote", "--heads", input.remoteUrl, input.branch], git);
  const alreadyThere = existing.stdout.trim().length > 0;
  input.logger.debug("工作区：远端 branch 探测完成", { repo: input.repo, branch: input.branch, exists: alreadyThere });

  input.logger.debug("工作区：正在推送 branch", { repo: input.repo, branch: input.branch, force: false });
  const result = await runGit(["push", input.remoteUrl, refspec], git);
  if (result.code !== 0) {
    input.logger.debug("工作区：push 被远端拒绝", {
      repo: input.repo,
      branch: input.branch,
      code: result.code,
      stderrTail: result.stderr.trim().slice(0, 400),
    });
    throw new Error(
      `git push ${input.branch} failed with ${result.code}: ${result.stderr.trim().slice(0, 400)}`,
    );
  }

  input.logger.info(alreadyThere ? "工作区：branch 已更新到远端" : "工作区：branch 已推送", {
    repo: input.repo,
    branch: input.branch,
  });
  return { pushed: !alreadyThere, remoteUrl: input.remoteUrl };
}
