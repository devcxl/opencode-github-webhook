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

export interface BaseWorkspaceRequest {
  repo: string;
  baseRef: string;
  jobId: string;
  /** When set, the worktree gets a new branch at the base tip; otherwise it is detached(read-only). */
  createBranch?: string;
  localPath?: string;
  remoteUrl?: string;
  token: string;
  worktreesRoot: string;
  logger: Logger;
  timeoutMs?: number;
}

export interface BaseWorkspace {
  path: string;
  sourceRepo: string;
  baseSha: string;
  branch: string | null;
}

function cacheRepoDir(worktreesRoot: string, repo: string): string {
  const { owner, name } = parseRepo(repo);
  return join(dirname(worktreesRoot), "repos", `${owner}__${name}.git`);
}

/** Where a repository's refs and worktrees come from: the operator's clone, or our bare cache. */
export function sourceRepoFor(input: { repo: string; worktreesRoot: string; localPath?: string }): string {
  return input.localPath ?? cacheRepoDir(input.worktreesRoot, input.repo);
}

function defaultRemoteUrl(repo: string): string {
  return `https://github.com/${repo}.git`;
}

/** The git remote a repository is fetched from and pushed to (GitHub Enterprise / tests override it). */
export function remoteUrlFor(input: { repo: string; remoteUrl?: string }): string {
  return input.remoteUrl ?? defaultRemoteUrl(input.repo);
}

function workspacePathFor(worktreesRoot: string, repo: string, jobId: string): string {
  return join(worktreesRoot, repo.replace("/", "__"), jobId);
}

interface GitBase {
  token: string;
  logger: Logger;
  timeoutMs?: number;
}

/** Local clone when configured, otherwise a bare cache clone created on first use. */
async function ensureSourceRepo(input: {
  repo: string;
  localPath?: string;
  remoteUrl: string;
  sourceRepo: string;
  git: GitBase;
}): Promise<void> {
  const { localPath, sourceRepo, git } = input;
  if (localPath) {
    await runGitOrThrow(["rev-parse", "--git-dir"], { ...git, cwd: sourceRepo });
    return;
  }

  await mkdir(dirname(sourceRepo), { recursive: true });
  const exists = await runGitOrThrow(["rev-parse", "--git-dir"], { ...git, cwd: sourceRepo }).then(
    () => true,
    () => false,
  );
  if (!exists) {
    git.logger.info("cloning repository cache", { repo: input.repo, sourceRepo });
    await runGitOrThrow(["clone", "--bare", "--filter=blob:none", input.remoteUrl, sourceRepo], {
      ...git,
      cwd: dirname(sourceRepo),
    });
  }
}

/**
 * Fetching by URL keeps working even when the local clone has no usable `origin` remote, and the
 * Pull Request ref works for fork and same-repo branches alike.
 */
async function fetchRefs(input: { sourceRepo: string; remoteUrl: string; refspecs: string[]; git: GitBase }): Promise<void> {
  await runGitOrThrow(["fetch", "--no-tags", "--prune", input.remoteUrl, ...input.refspecs], {
    ...input.git,
    cwd: input.sourceRepo,
  });
}

async function addWorktree(input: {
  sourceRepo: string;
  workspacePath: string;
  revision: string;
  createBranch?: string;
  git: GitBase;
}): Promise<void> {
  await rm(input.workspacePath, { recursive: true, force: true });
  await mkdir(dirname(input.workspacePath), { recursive: true });

  // `-B` (create or reset): re-running the same job must start from the base tip again, and the
  // branch lives in our own namespace (`gh-bot/...`) so resetting it cannot touch a human's work.
  const args = input.createBranch
    ? ["worktree", "add", "-B", input.createBranch, input.workspacePath, input.revision]
    : ["worktree", "add", "--detach", input.workspacePath, input.revision];
  await runGitOrThrow(args, { ...input.git, cwd: input.sourceRepo });
}

/**
 * A worktree at the tip of a base branch, used by jobs that need the repository to think or work
 * with: `ready` replies read the code before answering, and (later) implement jobs branch from it
 * (design §7). Without `createBranch` the checkout is detached, i.e. read-only by intent.
 */
export async function provisionBaseWorkspace(request: BaseWorkspaceRequest): Promise<BaseWorkspace> {
  const { repo, baseRef, jobId, token, worktreesRoot, logger } = request;
  const git: GitBase = { token, logger, timeoutMs: request.timeoutMs };
  const sourceRepo = request.localPath ?? cacheRepoDir(worktreesRoot, repo);
  const remoteUrl = request.remoteUrl ?? defaultRemoteUrl(repo);
  const workspacePath = workspacePathFor(worktreesRoot, repo, jobId);

  await ensureSourceRepo({ repo, localPath: request.localPath, remoteUrl, sourceRepo, git });
  await fetchRefs({
    sourceRepo,
    remoteUrl,
    refspecs: [`+refs/heads/${baseRef}:refs/ghw/base/${baseRef}`],
    git,
  });

  await addWorktree({
    sourceRepo,
    workspacePath,
    revision: `refs/ghw/base/${baseRef}`,
    ...(request.createBranch ? { createBranch: request.createBranch } : {}),
    git,
  });

  const baseSha = (await runGitOrThrow(["rev-parse", "HEAD"], { ...git, cwd: workspacePath })).stdout.trim();
  logger.info("base workspace ready", { repo, baseRef, path: workspacePath, branch: request.createBranch ?? null });

  return { path: workspacePath, sourceRepo, baseSha, branch: request.createBranch ?? null };
}

/**
 * One git worktree per job (ADR 0003), checked out at the pull request head.
 */
export async function provisionWorkspace(request: WorkspaceRequest): Promise<Workspace> {
  const { repo, prNumber, baseRef, jobId, token, worktreesRoot, logger } = request;
  const git: GitBase = { token, logger, timeoutMs: request.timeoutMs };
  const sourceRepo = request.localPath ?? cacheRepoDir(worktreesRoot, repo);
  const remoteUrl = request.remoteUrl ?? defaultRemoteUrl(repo);
  const workspacePath = workspacePathFor(worktreesRoot, repo, jobId);

  await ensureSourceRepo({ repo, localPath: request.localPath, remoteUrl, sourceRepo, git });
  await fetchRefs({
    sourceRepo,
    remoteUrl,
    refspecs: [`+refs/pull/${prNumber}/head:refs/ghw/pull/${prNumber}`, `+refs/heads/${baseRef}:refs/ghw/base/${baseRef}`],
    git,
  });

  await addWorktree({ sourceRepo, workspacePath, revision: `refs/ghw/pull/${prNumber}`, git });

  const headSha = (await runGitOrThrow(["rev-parse", "HEAD"], { ...git, cwd: workspacePath })).stdout.trim();
  const baseSha = (
    await runGitOrThrow(["merge-base", `refs/ghw/base/${baseRef}`, "HEAD"], { ...git, cwd: workspacePath })
  ).stdout.trim();

  const diff = (await runGitOrThrow(["diff", "--no-color", baseSha, headSha], { ...git, cwd: workspacePath }))
    .stdout;
  const nameStatus = (
    await runGitOrThrow(["diff", "--name-status", baseSha, headSha], { ...git, cwd: workspacePath })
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
 * Drop a worktree (either flavour). The `refs/ghw/*` refs stay behind on purpose: they are a few
 * lightweight pointers per pull request and keeping them makes a re-run cheap (see docs/design.md §7).
 */
export async function removeWorkspace(
  workspace: { path: string; sourceRepo: string },
  logger: Logger,
  timeoutMs?: number,
): Promise<void> {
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
    await runGitOrThrow(["worktree", "prune"], { cwd: workspace.sourceRepo, logger, timeoutMs }).catch(() => undefined);
  }
}
