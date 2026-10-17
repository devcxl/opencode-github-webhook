// W1 review 流程：取 PR → 新鲜度与规模闸门 → 幂等查重 → 隔离 worktree 里跑一次评审会话 →
// 定位行内评论，最后经串行写队列发布一条 COMMENT review。
import type { Config } from "../config.ts";
import type { GitHubClient } from "../github/client.ts";
import type { WriteQueue } from "../github/writeQueue.ts";
import {
  createPullRequestReview,
  getPullRequest,
  hasReviewMarker,
  listPullRequestFiles,
  listReviews,
  reviewMarker,
} from "../github/pulls.ts";
import type { JobHandler, JobOutcome } from "./types.ts";
import type { Logger } from "../log.ts";
import { commentableLines, formatLineRanges, partitionCommentable } from "../github/diff.ts";
import { reviewResult, severityAtLeast, type ReviewComment, type ReviewResult } from "../output/schema.ts";
import { handleContractFailure, precheckDailyCap } from "./budget-notice.ts";
import { budgetLimits, runContractSession } from "./session-run.ts";
import { sessionFooter } from "./session-footer.ts";
import { buildReviewPrompt, REVIEW_RETRY_PROMPT } from "../prompt/review.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/db.ts";
import type { Job } from "../store/jobs.ts";
import type { Workspace, WorkspaceRequest } from "../workspace/provision.ts";

/** 由宿主填写的 workspace 字段（roots、limits、logger）。 */
export type ProvisionRequest = Omit<WorkspaceRequest, "worktreesRoot" | "maxDiffLines" | "logger">;

export interface ReviewJobDeps {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  runtime: BotSessionRuntime;
  provision: (request: ProvisionRequest) => Promise<Workspace>;
  remove: (workspace: Workspace, logger: Logger) => Promise<void>;
  worktreesRoot: string;
  gitToken: string;
  model?: ModelRef;
  now?: () => number;
}

function inlineBody(comment: ReviewComment): string {
  return `**[${comment.severity}]** ${comment.body}`;
}

export function buildReviewBody(input: {
  review: ReviewResult;
  dropped: readonly ReviewComment[];
  model?: ModelRef;
  cost?: { usd: number; tokens: number } | null;
  sessionId: string;
  headSha: string;
}): string {
  const lines: string[] = ["🤖 gh-webhook 自动评审（event=COMMENT，未经人工审阅）", "", input.review.summary];

  if (input.dropped.length > 0) {
    lines.push("", `以下 ${input.dropped.length} 条意见无法定位到 diff 行，作为引用附在此处：`);
    for (const comment of input.dropped) {
      lines.push(`- \`${comment.path}\`:${comment.line} — **[${comment.severity}]** ${comment.body.slice(0, 400)}`);
    }
  }

  lines.push("", `_${sessionFooter(input)}_`, "", reviewMarker(input.headSha));
  return lines.join("\n");
}

/**
 * W1 —— 评审一个 pull request（design §7）。
 *
 * 顺序很重要：先过新鲜度过滤，再查幂等，然后开隔离 worktree、跑带 guard 的会话，
 * 最后才通过串行写队列发布一次。
 */
export function createReviewHandler(deps: ReviewJobDeps): JobHandler {
  const now = deps.now ?? Date.now;

  return async (job, ctx): Promise<JobOutcome> => {
    const { db, logger } = ctx;
    const repoConfig = deps.config.repos[job.repo];
    if (!repoConfig) return { status: "skipped", reason: `repo-not-configured:${job.repo}` };

    const prNumber = job.targetNumber;
    const phase = (kind: string, detail?: string) => appendJobEvent(db, job.id, kind, detail, now());

    const pr = await getPullRequest(deps.github, job.repo, prNumber);
    phase("fetched-pull", `#${pr.number} ${pr.state} head=${pr.headSha.slice(0, 7)}`);

    if (pr.state !== "open") return { status: "skipped", reason: `pull-request-${pr.state}` };
    if (pr.draft) return { status: "skipped", reason: "draft" };
    if (pr.fromFork && !repoConfig.allowForks) return { status: "skipped", reason: "fork-not-allowed" };
    if (pr.changedFiles > repoConfig.review.maxChangedFiles) {
      return { status: "skipped", reason: `too-many-files:${pr.changedFiles}` };
    }
    const changedLines = pr.additions + pr.deletions;
    if (changedLines > repoConfig.review.maxDiffLines) {
      return { status: "skipped", reason: `diff-too-large:${changedLines}` };
    }
    if (pr.headSha !== job.headSha) {
      logger.info("作业：head 在 webhook 发出后已变动，改为评审当前 head", {
        jobHeadSha: job.headSha,
        currentHeadSha: pr.headSha,
      });
    }

    const marker = reviewMarker(pr.headSha);
    if (!deps.config.dryRun) {
      const reviews = await listReviews(deps.github, job.repo, prNumber);
      if (hasReviewMarker(reviews, marker)) {
        logger.debug("作业：review 已评审过同一 head，跳过", {
          repo: job.repo,
          pr: prNumber,
          jobId: job.id,
          headSha: pr.headSha,
        });
        return { status: "skipped", reason: "already-reviewed" };
      }
    }

    // 当日额度已经用完时，连 checkout 都不去取。
    const capped = await precheckDailyCap(
      { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
      { db, limits: deps.config.limits, now: now(), repo: job.repo, number: prNumber, jobId: job.id, kind: "review", phase },
    );
    if (capped) return { status: "expired", reason: "daily-cap" };

    const workspace = await deps.provision({
      repo: job.repo,
      prNumber,
      baseRef: pr.baseRef,
      jobId: job.id,
      localPath: repoConfig.localPath,
      remoteUrl: repoConfig.remoteUrl,
      token: deps.gitToken,
    });
    phase("workspace-ready", `${workspace.path} (diff ${workspace.diffLines} lines)`);
    logger.debug("作业：review 工作区就绪", {
      repo: job.repo,
      pr: prNumber,
      jobId: job.id,
      path: workspace.path,
      diffLines: workspace.diffLines,
      truncated: workspace.truncated,
      headSha: pr.headSha,
    });

    // 会话之前先取文件列表：prompt 必须给出评论可以指向的新文件行号，
    // 否则 agent 容易去数 diff 文件内部的行号。
    const files = await listPullRequestFiles(deps.github, job.repo, prNumber, repoConfig.review.maxChangedFiles + 10);
    const patches = new Map<string, string | null>(files.map((file) => [file.filename, file.patch]));
    const commentable = files
      .slice(0, 30)
      .map((file) => ({ path: file.filename, lines: formatLineRanges(commentableLines(file.patch)) }));
    phase("files-fetched", `${files.length} files, commentable lines: ${commentable.map((entry) => `${entry.path}:${entry.lines}`).join(" ")}`);
    logger.debug("作业：review 行号映射", {
      repo: job.repo,
      pr: prNumber,
      jobId: job.id,
      files: files.length,
      commentableFiles: commentable.length,
      paths: commentable.map((entry) => entry.path),
    });
    logger.debug("作业：review prompt 要点", {
      repo: job.repo,
      pr: prNumber,
      jobId: job.id,
      headSha: pr.headSha,
      changedFiles: pr.changedFiles,
      changedLines,
      diffLines: workspace.diffLines,
      diffTruncated: workspace.truncated,
      minSeverity: repoConfig.review.minSeverity,
      agent: deps.config.agents.review,
    });

    let sessionId: string | undefined;
    try {
      // 所有 job 共用同一个会话执行器：同样的激活闸门、同样的文本等待语义、
      // 同样只纠正一轮，以及同样的消耗上限（见 session-run.ts）。
      let review: ReviewResult;
      try {
        const run = await runContractSession(
          { runtime: deps.runtime, logger, now },
          {
            db,
            jobId: job.id,
            title: `Review PR #${prNumber} — ${job.repo}`,
            agent: deps.config.agents.review,
            directory: workspace.path,
            metadata: {
              source: "github-webhook",
              jobId: job.id,
              kind: "review",
              repo: job.repo,
              number: prNumber,
              headSha: pr.headSha,
            },
            ...(deps.model ? { model: deps.model } : {}),
            timeoutMs: deps.config.limits.reviewTimeoutMs,
            prompt: buildReviewPrompt({
              repo: job.repo,
              prNumber,
              title: pr.title,
              body: pr.body,
              author: pr.authorLogin,
              baseRef: pr.baseRef,
              headRef: pr.headRef,
              headSha: pr.headSha,
              diffPath: ".ghw/pr.diff",
              diffLines: workspace.diffLines,
              truncated: workspace.truncated,
              changedFiles: pr.changedFiles,
              changedLines,
              minSeverity: repoConfig.review.minSeverity,
              commentable,
            }),
            retryPrompt: REVIEW_RETRY_PROMPT,
            schema: reviewResult,
            budget: budgetLimits(db, "review", deps.config.limits),
          },
        );
        review = run.value;
        sessionId = run.sessionId;
      } catch (error) {
        return await handleContractFailure(
          { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
          error,
          { repo: job.repo, number: prNumber, jobId: job.id, kind: "review", directory: workspace.path, phase },
        );
      }

      phase("parsed", `${review.comments.length} comments, verdict=${review.verdict}`);

      const aboveThreshold = review.comments.filter((comment) =>
        severityAtLeast(comment.severity, repoConfig.review.minSeverity),
      );
      const { located, dropped } = partitionCommentable(aboveThreshold, patches);

      logger.debug("作业：review 会话结果", {
        repo: job.repo,
        pr: prNumber,
        jobId: job.id,
        sessionId,
        verdict: review.verdict,
        comments: review.comments.length,
        aboveThreshold: aboveThreshold.length,
        located: located.length,
        dropped: dropped.length,
      });
      if (dropped.length > 0) {
        logger.debug("作业：review 意见无法定位到 diff 行", {
          repo: job.repo,
          pr: prNumber,
          jobId: job.id,
          dropped: dropped.map((comment) => `${comment.path}:${comment.line}`),
        });
      }

      const cost = await deps.runtime.cost(sessionId).catch(() => null);
      const body = buildReviewBody({ review, dropped, model: deps.model, cost, sessionId, headSha: pr.headSha });

      if (deps.config.dryRun) {
        logger.info("作业：dry run，评审未发布", {
          repo: job.repo,
          prNumber,
          inline: located.length,
          dropped: dropped.length,
          verdict: review.verdict,
          summary: review.summary.slice(0, 300),
        });
        phase("dry-run-publish", `${located.length} inline, ${dropped.length} degraded`);
        // 记为 `skipped` 而不是 `succeeded`：什么都没发布，业务幂等键要留给之后的一次真实运行（design §9.2）。
        return { status: "skipped", reason: "dry-run", sessionId, directory: workspace.path };
      }

      const published = await deps.writes.run(`review:${job.repo}#${prNumber}`, () =>
        createPullRequestReview(deps.github, {
          repo: job.repo,
          number: prNumber,
          commitId: pr.headSha,
          body,
          comments: located.map((comment) => ({
            path: comment.path,
            line: comment.line,
            side: comment.side,
            body: inlineBody(comment),
          })),
        }),
      );
      phase("published", `review ${published.id}`);
      deps.runtime.forget(sessionId);
      return { status: "succeeded", reason: "published", sessionId, directory: workspace.path };
    } finally {
      await deps.remove(workspace, logger).catch((error: unknown) => {
        logger.warn("作业：worktree 清理失败", { path: workspace.path, error });
      });
    }
  };
}

/** 为 RPC status 视图与测试导出。 */
export type ReviewJob = Job;
