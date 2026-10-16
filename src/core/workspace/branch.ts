import type { Logger } from "../log.ts";
import { runGit, runGitOrThrow } from "./git.ts";

export interface WorktreeState {
  /** Commits on top of the base tip, newest first (`git log --oneline base..HEAD`). */
  commits: string[];
  /** One-line diff summary, e.g. "3 files changed, 40 insertions(+)". */
  changedFilesSummary: string;
  /** Uncommitted paths, so the tool can rescue work the agent forgot to commit. */
  uncommitted: string[];
}

/** What actually happened on this branch: the numbers printed in a dry run come from here. */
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
  return { commits, changedFilesSummary, uncommitted };
}

/**
 * Commit whatever the agent left uncommitted. The prompt asks the agent to commit its work; if it
 * forgets, throwing the change away would be the worst possible outcome, so the tool commits it
 * with a message of its own making (design §7 W3: the product is assembled by code, not by the
 * agent's good intentions).
 */
export async function commitWorktreeChanges(input: {
  path: string;
  message: string;
  logger?: Logger;
}): Promise<boolean> {
  const git = { cwd: input.path, logger: input.logger };
  const dirty = (await runGitOrThrow(["status", "--porcelain"], git)).stdout.trim();
  if (dirty.length === 0) return false;

  await runGitOrThrow(["add", "-A"], git);
  const staged = await runGit(["diff", "--cached", "--quiet"], git);
  if (staged.code === 0) return false; // nothing staged (e.g. only ignored files)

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
  input.logger?.info("committed changes left behind by the agent", { path: input.path, message: input.message });
  return true;
}
