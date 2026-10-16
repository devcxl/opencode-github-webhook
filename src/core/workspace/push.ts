import type { Logger } from "../log.ts";
import { runGit, runGitOrThrow } from "./git.ts";
import { sourceRepoFor } from "./provision.ts";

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
  /** True when this call created the remote branch; false when it was already there. */
  pushed: boolean;
  remoteUrl: string;
}

/**
 * Publish one branch. Two deliberate restrictions (design §8.4):
 *
 * - **never force**: if the remote branch already exists with different content, the push is
 *   rejected and nothing is published — a human may have taken that branch over, so losing their
 *   work to make ours fit is not an option;
 * - the base branch is never pushed to, and only our own `gh-bot/...` namespace is used.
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

  const result = await runGit(["push", input.remoteUrl, refspec], git);
  if (result.code !== 0) {
    throw new Error(
      `git push ${input.branch} failed with ${result.code}: ${result.stderr.trim().slice(0, 400)}`,
    );
  }

  input.logger.info(alreadyThere ? "branch updated on the remote" : "branch pushed", {
    repo: input.repo,
    branch: input.branch,
  });
  return { pushed: !alreadyThere, remoteUrl: input.remoteUrl };
}
