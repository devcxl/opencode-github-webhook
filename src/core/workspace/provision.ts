import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Logger } from "../log.ts";
import { parseRepo } from "../repo.ts";
import { runGitOrThrow } from "./git.ts";

/**
 * worktree 供给：让源仓库（operator 的本地 clone，或我们的 bare 缓存）就位 → fetch 需要的 ref
 * → 建 worktree；PR 的 diff 也在这里落盘（design §7）。
 */

/** review 作业的 worktree 需求：检出 PR head，并产出 diff 与文件清单。 */
export interface WorkspaceRequest {
  repo: string;
  prNumber: number;
  /** webhook payload 里的 base 分支名；merge base 在本地算。 */
  baseRef: string;
  jobId: string;
  /** 复用已有的 clone，而不是维护一个 bare 缓存 clone。 */
  localPath?: string;
  /** 覆盖 `https://github.com/<repo>.git`（GitHub Enterprise，或测试里的 file:// remote）。 */
  remoteUrl?: string;
  token: string;
  worktreesRoot: string;
  maxDiffLines: number;
  logger: Logger;
  timeoutMs?: number;
}

/** 供给好的 review 工作区；`diffLines`/`truncated` 说明落盘的 diff 是否被截断。 */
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

/** base 工作区的需求：在 base 分支 tip 上开一个 worktree（`ready` 答复与 implement 作业的起点）。 */
export interface BaseWorkspaceRequest {
  repo: string;
  baseRef: string;
  jobId: string;
  /** 给了就在 base tip 上建新分支；否则 detached（按意图是只读）。 */
  createBranch?: string;
  localPath?: string;
  remoteUrl?: string;
  token: string;
  worktreesRoot: string;
  logger: Logger;
  timeoutMs?: number;
}

/** 供给好的 base 工作区；`branch` 为 null 表示 detached checkout。 */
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

/** 一个仓库的 ref 与 worktree 从哪里来：operator 的 clone，或我们的 bare 缓存。 */
export function sourceRepoFor(input: { repo: string; worktreesRoot: string; localPath?: string }): string {
  return input.localPath ?? cacheRepoDir(input.worktreesRoot, input.repo);
}

function defaultRemoteUrl(repo: string): string {
  return `https://github.com/${repo}.git`;
}

/** 一个仓库 fetch/push 用的 git remote（GitHub Enterprise 与测试会覆盖它）。 */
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

/**
 * 配了本地 clone 就用它，否则用 bare 缓存 clone（首次使用时建）。
 * 缓存用 `--filter=blob:none` 部分克隆，只为省磁盘；`rev-parse` 拿来当存在性探针。
 */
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
    git.logger.debug("工作区：使用本地 clone 作为源仓库", { repo: input.repo, sourceRepo });
    return;
  }

  await mkdir(dirname(sourceRepo), { recursive: true });
  const exists = await runGitOrThrow(["rev-parse", "--git-dir"], { ...git, cwd: sourceRepo }).then(
    () => true,
    () => false,
  );
  if (!exists) {
    git.logger.info("工作区：正在克隆仓库缓存", { repo: input.repo, sourceRepo });
    await runGitOrThrow(["clone", "--bare", "--filter=blob:none", input.remoteUrl, sourceRepo], {
      ...git,
      cwd: dirname(sourceRepo),
    });
    git.logger.debug("工作区：仓库缓存克隆完成", { repo: input.repo, sourceRepo });
  } else {
    git.logger.debug("工作区：复用仓库缓存", { repo: input.repo, sourceRepo });
  }
}

/**
 * 按 URL fetch，即使本地 clone 没有可用的 `origin` remote 也照样能工作；用 Pull Request ref
 * 则让 fork 分支和同仓库分支走同一条路。
 */
async function fetchRefs(input: { sourceRepo: string; remoteUrl: string; refspecs: string[]; git: GitBase }): Promise<void> {
  input.git.logger.debug("工作区：正在 fetch refs", {
    sourceRepo: input.sourceRepo,
    remoteUrl: input.remoteUrl,
    refspecs: input.refspecs,
  });
  await runGitOrThrow(["fetch", "--no-tags", "--prune", input.remoteUrl, ...input.refspecs], {
    ...input.git,
    cwd: input.sourceRepo,
  });
}

/** 清掉旧目录再 `worktree add`；给了 createBranch 就建/重置分支，否则 detached 检出。 */
async function addWorktree(input: {
  sourceRepo: string;
  workspacePath: string;
  revision: string;
  createBranch?: string;
  git: GitBase;
}): Promise<void> {
  await rm(input.workspacePath, { recursive: true, force: true });
  await mkdir(dirname(input.workspacePath), { recursive: true });

  // `-B`（创建或重置）：同一个 job 重跑必须再次从 base tip 开始；分支在我们的命名空间
  // （`gh-bot/...`）里，所以重置它碰不到别人的工作。
  const args = input.createBranch
    ? ["worktree", "add", "-B", input.createBranch, input.workspacePath, input.revision]
    : ["worktree", "add", "--detach", input.workspacePath, input.revision];
  input.git.logger.debug("工作区：正在创建 worktree", {
    sourceRepo: input.sourceRepo,
    path: input.workspacePath,
    revision: input.revision,
    branch: input.createBranch ?? null,
  });
  await runGitOrThrow(args, { ...input.git, cwd: input.sourceRepo });
  input.git.logger.debug("工作区：worktree 已创建", { path: input.workspacePath });
}

/**
 * base 分支 tip 上的 worktree，给那些需要"看着仓库"思考或干活的作业：`ready` 的答复会先读代码
 * 再回答，（后续的）implement 作业从它开分支（design §7）。不给 `createBranch` 时是 detached
 * checkout，即按意图只读。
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
  logger.debug("工作区：base tip 已解析", { repo, baseRef, baseSha, branch: request.createBranch ?? null });
  logger.info("工作区：base 工作区就绪", { repo, baseRef, path: workspacePath, branch: request.createBranch ?? null });

  return { path: workspacePath, sourceRepo, baseSha, branch: request.createBranch ?? null };
}

/**
 * 每个 job 一个 git worktree（ADR 0003），检出到 pull request 的 head。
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
  // 取 merge-base 而不是 base ref 的 tip：PR 可能落后于 base，diff 必须只算 PR 自己的改动。
  const baseSha = (
    await runGitOrThrow(["merge-base", `refs/ghw/base/${baseRef}`, "HEAD"], { ...git, cwd: workspacePath })
  ).stdout.trim();
  logger.debug("工作区：PR head 与 merge-base 已解析", { repo, prNumber, headSha, baseSha });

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
  logger.debug("工作区：diff 已计算", {
    repo,
    prNumber,
    baseSha,
    headSha,
    diffLines: lines.length,
    keptLines: kept.length,
    truncated,
    changedFiles: nameStatus.split("\n").filter(Boolean).length,
  });

  const diffPath = join(workspacePath, ".ghw", "pr.diff");
  const changedFilesPath = join(workspacePath, ".ghw", "changed-files.txt");
  await mkdir(dirname(diffPath), { recursive: true });
  await writeFile(diffPath, diffBody, "utf8");
  await writeFile(changedFilesPath, nameStatus, "utf8");
  logger.debug("工作区：diff 与文件清单已落盘", { repo, prNumber, diffPath, changedFilesPath });

  logger.info("工作区：就绪", { repo, prNumber, path: workspacePath, diffLines: kept.length, truncated });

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
 * 回收 worktree（两种都适用）。`refs/ghw/*` 这几个 ref 刻意留着：每个 PR 就几个轻量指针，
 * 留着能让重跑变便宜（见 docs/design.md §7）。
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
    logger.debug("工作区：worktree 已移除", { path: workspace.path, sourceRepo: workspace.sourceRepo });
  } catch (error) {
    logger.warn("工作区：worktree 移除失败，改为直接删除", {
      path: workspace.path,
      error: (error as Error).message,
    });
    await rm(workspace.path, { recursive: true, force: true });
    await runGitOrThrow(["worktree", "prune"], { cwd: workspace.sourceRepo, logger, timeoutMs }).catch(() => undefined);
    logger.debug("工作区：worktree 目录已直接删除并 prune", { path: workspace.path });
  }
}
