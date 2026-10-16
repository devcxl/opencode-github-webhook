import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Logger } from "../log.ts";
import { parseRepo } from "../github/pulls.ts";
import { runGitOrThrow } from "./git.ts";

export interface WorkspaceRequest {
  repo: string;
  prNumber: number;
  /** Base branch name from the webhook payload; the merge base is computed locally. */
  baseRef: string;
  jobId: string;
  /** Reuse an existing clone instead of keeping a bare cache clone. */
  localPath?: string;
  /** Overrides `https://github.com/<repo>.git` (GitHub Enterprise or a file:// remote in tests). */
  remoteUrl?: string;
  token: string;
  worktreesRoot: string;
  maxDiffLines: number;
  logger: Logger;
  timeoutMs?: number;
}

export interface Workspace {
  path: string;
  sourceRepo: string;
  baseSha: string;
  headSha: string;
  diffPath: string;
  changedFilesPath: string;
  diffLines: number;
  truncated: boolean;
}

function cacheRepoDir(worktreesRoot: string, repo: string): string {
  const { owner, name } = parseRepo(repo);
  return join(dirname(worktreesRoot), "repos", `${owner}__${name}.git`);
}

function defaultRemoteUrl(repo: string): string {
  return `https://github.com/${repo}.git`;
}

/**
 * One git worktree per job (ADR 0003). The pull request head is fetched through the
 * `refs/pull/<n>/head` ref so forks and same-repo branches are handled the same way.
 */
export async function provisionWorkspace(request: WorkspaceRequest): Promise<Workspace> {
  const { repo, prNumber, baseRef, jobId, token, worktreesRoot, logger } = request;
  const base = { token, logger, timeoutMs: request.timeoutMs };
  const sourceRepo = request.localPath ?? cacheRepoDir(worktreesRoot, repo);
  const remoteUrl = request.remoteUrl ?? defaultRemoteUrl(repo);
  const workspacePath = join(worktreesRoot, repo.replace("/", "__"), jobId);

  if (request.localPath) {
    await runGitOrThrow(["rev-parse", "--git-dir"], { ...base, cwd: sourceRepo });
  } else {
    await mkdir(dirname(sourceRepo), { recursive: true });
    const exists = await runGitOrThrow(["rev-parse", "--git-dir"], { ...base, cwd: sourceRepo }).then(
      () => true,
      () => false,
    );
    if (!exists) {
      logger.info("cloning repository cache", { repo, sourceRepo });
      await runGitOrThrow(["clone", "--bare", "--filter=blob:none", remoteUrl, sourceRepo], {
        ...base,
        cwd: dirname(sourceRepo),
      });
    }
  }

  // Fetching by URL keeps working even when the local clone has no usable `origin` remote.
  await runGitOrThrow(
    [
      "fetch",
      "--no-tags",
      "--prune",
      remoteUrl,
      `+refs/pull/${prNumber}/head:refs/ghw/pull/${prNumber}`,
      `+refs/heads/${baseRef}:refs/ghw/base/${baseRef}`,
    ],
    { ...base, cwd: sourceRepo },
  );

  await rm(workspacePath, { recursive: true, force: true });
  await mkdir(dirname(workspacePath), { recursive: true });
  await runGitOrThrow(["worktree", "add", "--detach", workspacePath, `refs/ghw/pull/${prNumber}`], {
    ...base,
    cwd: sourceRepo,
  });

  const headSha = (await runGitOrThrow(["rev-parse", "HEAD"], { ...base, cwd: workspacePath })).stdout.trim();
  const baseSha = (
    await runGitOrThrow(["merge-base", `refs/ghw/base/${baseRef}`, "HEAD"], { ...base, cwd: workspacePath })
  ).stdout.trim();

  const diff = (await runGitOrThrow(["diff", "--no-color", baseSha, headSha], { ...base, cwd: workspacePath }))
    .stdout;
  const nameStatus = (
    await runGitOrThrow(["diff", "--name-status", baseSha, headSha], { ...base, cwd: workspacePath })
  ).stdout;

  const lines = diff.split("\n");
  const truncated = lines.length > request.maxDiffLines;
  const kept = truncated ? lines.slice(0, request.maxDiffLines) : lines;
  const diffBody = truncated
    ? `${kept.join("\n")}\n\n[... diff truncated at ${request.maxDiffLines} lines; read individual files for the rest ...]\n`
    : diff;

  const diffPath = join(workspacePath, ".ghw", "pr.diff");
  const changedFilesPath = join(workspacePath, ".ghw", "changed-files.txt");
  await mkdir(dirname(diffPath), { recursive: true });
  await writeFile(diffPath, diffBody, "utf8");
  await writeFile(changedFilesPath, nameStatus, "utf8");

  logger.info("workspace ready", { repo, prNumber, path: workspacePath, diffLines: kept.length, truncated });

  return {
    path: workspacePath,
    sourceRepo,
    baseSha,
    headSha,
    diffPath,
    changedFilesPath,
    diffLines: kept.length,
    truncated,
  };
}

/**
 * Drop the worktree. The `refs/ghw/*` refs stay behind on purpose: they are a few lightweight
 * pointers per pull request and keeping them makes a re-run cheap (see docs/design.md §7).
 */
export async function removeWorkspace(workspace: Workspace, logger: Logger, timeoutMs?: number): Promise<void> {
  try {
    await runGitOrThrow(["worktree", "remove", "--force", workspace.path], {
      cwd: workspace.sourceRepo,
      logger,
      timeoutMs,
    });
  } catch (error) {
    logger.warn("worktree removal failed; falling back to a plain delete", {
      path: workspace.path,
      error: (error as Error).message,
    });
    await rm(workspace.path, { recursive: true, force: true });
    await runGitOrThrow(["worktree", "prune"], { cwd: workspace.sourceRepo, logger, timeoutMs }).catch(
      () => undefined,
    );
  }
}
