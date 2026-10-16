import type { Config } from "../config.ts";
import type { GitHubClient } from "../github/client.ts";
import {
  commentMarker,
  createIssueComment,
  getCollaboratorPermission,
  getIssue,
  getRepoDefaultBranch,
  hasCommentMarker,
  listIssueComments,
  type RepoPermission,
} from "../github/issues.ts";
import type { WriteQueue } from "../github/writeQueue.ts";
import { workResult, type WorkResult } from "../output/schema.ts";
import { readOnlyPermissions } from "../policy/permissions.ts";
import { buildReplyPrompt, REPLY_RETRY_PROMPT } from "../prompt/reply.ts";
import { issueBodyHash } from "../router/route.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { spentToday } from "../store/budget.ts";
import { appendJobEvent } from "../store/db.ts";
import { handleBudgetStop, publishBudgetNotice } from "./budget-notice.ts";
import { ContractSessionError, runContractSession } from "./session-run.ts";
import { classifyIssue } from "./classify.ts";
import type { JobHandler, JobOutcome } from "./types.ts";
import type { BaseWorkspace } from "../workspace/provision.ts";
import type { TestRunResult } from "../workspace/test-run.ts";
import { runImplement } from "./implement.ts";

/** Stable per-repository directory for text-only sessions (see core/workspace/scratch.ts). */
export type ScratchDirProvider = (input: { repo: string }) => Promise<string>;

export interface ReadyJobDeps {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  runtime: BotSessionRuntime;
  /** Directory for the classification session; the reply itself runs in the checkout. */
  scratchDir: ScratchDirProvider;
  provisionBase: (request: {
    repo: string;
    baseRef: string;
    jobId: string;
    createBranch?: string;
    /** Reuse the operator's clone / a non-default remote, exactly like the review path does. */
    localPath?: string;
    remoteUrl?: string;
  }) => Promise<BaseWorkspace>;
  /** Runs the repository's configured test command (the host supplies the scrubbed environment). */
  runTests: (input: { command: string; cwd: string }) => Promise<TestRunResult>;
  removeWorkspace: (workspace: BaseWorkspace, logger: import("../log.ts").Logger) => Promise<void>;
  model?: ModelRef;
  now?: () => number;
}

/** The reply to post, depending on what the agent decided. Never creates anything but a comment. */
export function buildReplyComment(result: WorkResult): string {
  const header =
    result.outcome === "answered"
      ? "🤖 自动答复（未经人工审阅）"
      : result.outcome === "needs_info"
        ? "🤖 这个问题还需要补充信息"
        : "🤖 未处理";

  const body: string[] = [header, ""];
  if (result.outcome === "answered") {
    body.push(result.answer ?? result.summary);
  } else if (result.outcome === "needs_info") {
    body.push(result.summary, "");
    body.push(...result.blockers.map((blocker) => `- ${blocker}`));
  } else {
    body.push(result.summary);
  }
  return body.join("\n");
}

/**
 * W3 — work on an issue a maintainer authorised with the `ready` label (design §7).
 *
 * Order matters and is the whole point of this handler:
 *   1. who is asking? — an authoritative permission query, before any session exists;
 *   2. what is this issue? — the shared classification (reused when it is still fresh);
 *   3. only then does work start.
 */
export function createReadyHandler(deps: ReadyJobDeps): JobHandler {
  const now = deps.now ?? Date.now;

  return async (job, ctx): Promise<JobOutcome> => {
    const { db, logger } = ctx;
    const repoConfig = deps.config.repos[job.repo];
    if (!repoConfig) return { status: "skipped", reason: `repo-not-configured:${job.repo}` };

    const issueNumber = job.targetNumber;
    const phase = (kind: string, detail?: string) => appendJobEvent(db, job.id, kind, detail, now());

    const payload = JSON.parse(job.payload) as Record<string, any>;
    const actor = typeof payload?.sender?.login === "string" ? payload.sender.login : null;
    if (!actor) return { status: "skipped", reason: "no-actor" };
    phase("actor", actor);

    const issue = await getIssue(deps.github, job.repo, issueNumber);
    phase("fetched-issue", `#${issue.number} ${issue.state} labels=[${issue.labels.join(",")}]`);

    if (issue.isPullRequest) return { status: "skipped", reason: "issue-is-pull-request" };
    if (issue.state !== "open") return { status: "skipped", reason: `issue-${issue.state}` };
    if (issue.locked) return { status: "skipped", reason: "locked" };

    // Authorisation first: an unauthorised actor must not cause a single model call, let alone a
    // session (design §8.1 — the label is the human approval, so who applied it must be checked).
    const allowlisted = repoConfig.ready.allowedUsers.includes(actor);
    let permission: RepoPermission | "allowlisted" = "allowlisted";
    if (!allowlisted) {
      permission = await getCollaboratorPermission(deps.github, job.repo, actor);
      if (!repoConfig.ready.allowedPermissions.includes(permission as RepoPermission)) {
        return { status: "skipped", reason: `actor-not-authorized:${actor}:${permission}` };
      }
    }
    phase("authorized", `${actor} (${permission})`);

    const bodyHash = issueBodyHash(issue.title, issue.body);
    const scratch = await deps.scratchDir({ repo: job.repo });

    let classification;
    try {
      classification = await classifyIssue(
        {
          runtime: deps.runtime,
          logger,
          agent: deps.config.agents.triage,
          model: deps.model,
          timeoutMs: deps.config.limits.triageTimeoutMs,
          now,
        },
        {
          db,
          jobId: job.id,
          facts: {
            repo: job.repo,
            number: issueNumber,
            title: issue.title,
            body: issue.body,
            author: issue.authorLogin,
            authorAssociation: issue.authorAssociation,
            commentCount: issue.comments,
            currentLabels: issue.labels,
          },
          bodyHash,
          directory: scratch,
          allowedLabels: Object.entries(repoConfig.triage.labels).map(([name, definition]) => ({
            name,
            ...(definition.description ? { description: definition.description } : {}),
          })),
          minConfidence: repoConfig.triage.minConfidence,
          // The intent may already be known from triage: do not pay for it twice.
          reuse: true,
          budget: {
            db,
            kind: "ready",
            perJobUsd: deps.config.limits.perJobUsd,
            dailyUsd: deps.config.limits.dailyUsd,
            perJobTokens: deps.config.limits.perJobTokens,
            dailyTokens: deps.config.limits.dailyTokens,
          },
        },
      );
    } catch (error) {
      if (!(error instanceof ContractSessionError)) throw error;
      if (
        await handleBudgetStop(
          { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
          { error, repo: job.repo, number: issueNumber, jobId: job.id, kind: "ready" },
        )
      ) {
        phase("budget-notice");
      }
      return { status: error.status, reason: error.reason, sessionId: error.sessionId, worktree: scratch };
    }
    phase("intent", `${classification.intent} (${classification.confidence}, reused=${classification.reused})`);

    // Do not even fetch a checkout when the day's allowance is already gone.
    const spentTodayUsd = spentToday(db, now());
    if (spentTodayUsd >= deps.config.limits.dailyUsd) {
      await publishBudgetNotice(
        { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
        {
          repo: job.repo,
          number: issueNumber,
          jobId: job.id,
          reason: "daily-cap",
          kind: "ready",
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
      return { status: "expired", reason: "daily-cap", worktree: undefined };
    }

    const baseRef = repoConfig.baseBranch ?? (await getRepoDefaultBranch(deps.github, job.repo));

    if (classification.intent !== "question") {
      if (!repoConfig.ready.implement.enabled) return { status: "skipped", reason: "implement-disabled" };
      return await runImplement(
        {
          config: deps.config,
          github: deps.github,
          writes: deps.writes,
          runtime: deps.runtime,
          provisionBase: (request) =>
            deps.provisionBase({
              ...request,
              ...(repoConfig.localPath ? { localPath: repoConfig.localPath } : {}),
              ...(repoConfig.remoteUrl ? { remoteUrl: repoConfig.remoteUrl } : {}),
            }),
          removeWorkspace: deps.removeWorkspace,
          runTests: deps.runTests,
          ...(deps.model ? { model: deps.model } : {}),
          now,
        },
        { job, db, logger, issue, baseRef, phase },
      );
    }

    const workspace = await deps.provisionBase({ repo: job.repo, baseRef, jobId: job.id });
    phase("workspace-ready", `${workspace.path} @ ${baseRef} (${workspace.baseSha.slice(0, 7)})`);

    try {
      let result: WorkResult;
      let sessionId: string;
      try {
        const run = await runContractSession(
        { runtime: deps.runtime, logger, now },
        {
          db,
          jobId: job.id,
          title: `Answer issue #${issueNumber} — ${job.repo}`,
          agent: deps.config.agents.implement,
          directory: workspace.path,
          metadata: {
            source: "github-webhook",
            jobId: job.id,
            kind: "ready-reply",
            repo: job.repo,
            number: issueNumber,
          },
          permissions: readOnlyPermissions(),
          ...(deps.model ? { model: deps.model } : {}),
          timeoutMs: deps.config.limits.triageTimeoutMs,
          prompt: buildReplyPrompt({
            repo: job.repo,
            number: issueNumber,
            title: issue.title,
            body: issue.body,
            author: issue.authorLogin,
            baseRef,
            hasCheckout: true,
          }),
          retryPrompt: REPLY_RETRY_PROMPT,
          schema: workResult,
          budget: {
            db,
            kind: "ready",
            perJobUsd: deps.config.limits.perJobUsd,
            dailyUsd: deps.config.limits.dailyUsd,
            perJobTokens: deps.config.limits.perJobTokens,
            dailyTokens: deps.config.limits.dailyTokens,
          },
        },
        );
        result = run.value;
        sessionId = run.sessionId;
      } catch (error) {
        if (!(error instanceof ContractSessionError)) throw error;
        if (
          await handleBudgetStop(
            { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
            { error, repo: job.repo, number: issueNumber, jobId: job.id, kind: "ready" },
          )
        ) {
          phase("budget-notice");
        }
        return { status: error.status, reason: error.reason, sessionId: error.sessionId, worktree: workspace.path };
      }
      phase("answered", `outcome=${result.outcome}`);

      const marker = commentMarker(job.id);
      const commentBody = buildReplyComment(result);
      const cost = await deps.runtime.cost(sessionId).catch(() => null);
      const footer: string[] = [];
      if (deps.model) footer.push(`模型 ${deps.model.providerID}/${deps.model.id}`);
      if (cost) footer.push(cost.usd > 0 ? `成本 $${cost.usd.toFixed(4)}（${cost.tokens} tokens）` : `${cost.tokens} tokens`);
      footer.push(`会话 ${sessionId}`);
      const body = `${commentBody}\n\n_${footer.join(" · ")}_\n\n${marker}`;

      if (deps.config.dryRun) {
        logger.info("dry run: reply not posted", {
          repo: job.repo,
          issue: issueNumber,
          outcome: result.outcome,
          body: body.slice(0, 400),
        });
        phase("dry-run-publish", `${result.outcome}, ${body.length} chars`);
        return { status: "skipped", reason: "dry-run", sessionId, worktree: workspace.path };
      }

      const existing = await listIssueComments(deps.github, { repo: job.repo, number: issueNumber });
      if (hasCommentMarker(existing, marker)) {
        phase("comment-already-present");
        return { status: "succeeded", reason: "already-answered", sessionId, worktree: workspace.path };
      }

      await deps.writes.run(`reply:${job.repo}#${issueNumber}`, () =>
        createIssueComment(deps.github, { repo: job.repo, number: issueNumber, body }),
      );
      phase("comment-posted");
      deps.runtime.forget(sessionId);
      return { status: "succeeded", reason: "answered", sessionId, worktree: workspace.path };
    } finally {
      await deps.removeWorkspace(workspace, logger).catch((error: unknown) => {
        logger.warn("workspace cleanup failed", { path: workspace.path, error });
      });
    }
  };
}
