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
import { readOnlyPermissions } from "../policy/permissions.ts";
import { publishBudgetNotice } from "./budget-notice.ts";
import { ContractSessionError, runContractSession } from "./session-run.ts";
import { buildReviewPrompt, REVIEW_RETRY_PROMPT } from "../prompt/review.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { spentToday } from "../store/budget.ts";
import { appendJobEvent } from "../store/db.ts";
import type { Job } from "../store/jobs.ts";
import type { Workspace, WorkspaceRequest } from "../workspace/provision.ts";

/** Workspace fields the host fills in (roots, limits, logger). */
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

  const footer: string[] = [];
  if (input.model) footer.push(`模型 ${input.model.providerID}/${input.model.id}`);
  if (input.cost) {
    footer.push(input.cost.usd > 0 ? `成本 $${input.cost.usd.toFixed(4)}（${input.cost.tokens} tokens）` : `${input.cost.tokens} tokens`);
  }
  footer.push(`会话 ${input.sessionId}`);
  lines.push("", `_${footer.join(" · ")}_`, "", reviewMarker(input.headSha));
  return lines.join("\n");
}

/**
 * W1 — review a pull request (design §7).
 *
 * Order matters: freshness filters, then the idempotency check, then the isolated worktree, then a
 * guarded session, and only then a single publish through the serialized write queue.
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
      logger.info("reviewing the current head, which moved since the webhook was sent", {
        jobHeadSha: job.headSha,
        currentHeadSha: pr.headSha,
      });
    }

    const marker = reviewMarker(pr.headSha);
    if (!deps.config.dryRun) {
      const reviews = await listReviews(deps.github, job.repo, prNumber);
      if (hasReviewMarker(reviews, marker)) return { status: "skipped", reason: "already-reviewed" };
    }

    // Do not even fetch a checkout when the day's allowance is already gone.
    const spentTodayUsd = spentToday(db, now());
    if (spentTodayUsd >= deps.config.limits.dailyUsd) {
      await publishBudgetNotice(
        { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
        {
          repo: job.repo,
          number: prNumber,
          jobId: job.id,
          reason: "daily-cap",
          kind: "review",
          daily: {
            usd: spentTodayUsd,
            limitUsd: deps.config.limits.dailyUsd,
            tokens: 0,
            limitTokens: deps.config.limits.dailyTokens,
            tripped: "usd" as const,
          },
        },
      );
      phase("budget-notice");
      return { status: "expired", reason: "daily-cap" };
    }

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

    // Fetch the files before the session: the prompt must state the exact new-file line numbers a
    // comment may target, otherwise the agent tends to count lines inside the diff file instead.
    const files = await listPullRequestFiles(deps.github, job.repo, prNumber, repoConfig.review.maxChangedFiles + 10);
    const patches = new Map<string, string | null>(files.map((file) => [file.filename, file.patch]));
    const commentable = files
      .slice(0, 30)
      .map((file) => ({ path: file.filename, lines: formatLineRanges(commentableLines(file.patch)) }));
    phase("files-fetched", `${files.length} files, commentable lines: ${commentable.map((entry) => `${entry.path}:${entry.lines}`).join(" ")}`);

    let sessionId: string | undefined;
    try {
      // One shared session runner for every job: same activation gate, same text-wait semantics,
      // same single corrective round, and the same spend ceilings (see session-run.ts).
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
            permissions: readOnlyPermissions(),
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
            budget: {
              db,
              kind: "review",
              perJobUsd: deps.config.limits.perJobUsd,
              dailyUsd: deps.config.limits.dailyUsd,
              perJobTokens: deps.config.limits.perJobTokens,
              dailyTokens: deps.config.limits.dailyTokens,
            },
          },
        );
        review = run.value;
        sessionId = run.sessionId;
      } catch (error) {
        if (!(error instanceof ContractSessionError)) throw error;
        if (error.reason === "budget" || error.reason === "daily-cap") {
          await publishBudgetNotice(
            { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
            {
              repo: job.repo,
              number: prNumber,
              jobId: job.id,
              reason: error.reason,
              kind: "review",
              ...(error.reason === "budget" ? { spend: error.spend } : { daily: error.spend }),
            },
          );
          phase("budget-notice");
        }
        return { status: error.status, reason: error.reason, sessionId: error.sessionId, worktree: workspace.path };
      }

      phase("parsed", `${review.comments.length} comments, verdict=${review.verdict}`);

      const aboveThreshold = review.comments.filter((comment) =>
        severityAtLeast(comment.severity, repoConfig.review.minSeverity),
      );
      const { located, dropped } = partitionCommentable(aboveThreshold, patches);

      const cost = await deps.runtime.cost(sessionId).catch(() => null);
      const body = buildReviewBody({ review, dropped, model: deps.model, cost, sessionId, headSha: pr.headSha });

      if (deps.config.dryRun) {
        logger.info("dry run: review not published", {
          repo: job.repo,
          prNumber,
          inline: located.length,
          dropped: dropped.length,
          verdict: review.verdict,
          summary: review.summary.slice(0, 300),
        });
        phase("dry-run-publish", `${located.length} inline, ${dropped.length} degraded`);
        // Reported as `skipped`, not `succeeded`: nothing was published, so the business key must
        // stay available for a later real run (design §9.2).
        return { status: "skipped", reason: "dry-run", sessionId, worktree: workspace.path };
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
      return { status: "succeeded", reason: "published", sessionId, worktree: workspace.path };
    } finally {
      await deps.remove(workspace, logger).catch((error: unknown) => {
        logger.warn("workspace cleanup failed", { path: workspace.path, error });
      });
    }
  };
}

/** Exported for the RPC status view and tests. */
export type ReviewJob = Job;
