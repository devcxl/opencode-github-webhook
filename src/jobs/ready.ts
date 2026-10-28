// W3 ready 流程的入口：先鉴权（`ready` label 即人工批准），再用共用分类判断意图——
// question 走答复评论，其余走 implement；开工前先过每日预算预检。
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
import { workResult, type WorkResult } from "../output/schema.ts";
import { buildReplyPrompt, REPLY_RETRY_PROMPT } from "../prompt/reply.ts";
import { issueBodyHash } from "../business-keys.ts";
import { appendJobEvent } from "../store/jobEvents.ts";
import { handleContractFailure, precheckDailyCap } from "./budget-notice.ts";
import { budgetLimits, runContractSession, type SessionCost } from "./session-run.ts";
import { buildReplyComment } from "./publish.ts";
import { sessionFooter } from "./session-footer.ts";
import { classifyIssue } from "./classify.ts";
import type { JobDeps } from "./context.ts";
import type { JobHandler, JobOutcome } from "./types.ts";
import { runImplement } from "./implement.ts";

/**
 * W3 —— 处理维护者用 `ready` label 授权的 issue（design §7）。
 *
 * 顺序就是这个 handler 的关键：
 *   1. 谁在要求？—— 先做权威的权限查询，此时任何会话都还不存在；
 *   2. 这是什么 issue？—— 用共用分类（结果还新鲜就直接复用）；
 *   3. 到这一步才开始干活。
 */
export function createReadyHandler(deps: JobDeps): JobHandler {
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

    // 先鉴权：未授权的 actor 不该引发一次模型调用，更别说一个会话
    //（design §8.1 —— label 即人工批准，所以必须查是谁打的）。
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
    const scratch = await deps.workspace.scratch(job.repo);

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
          // intent 可能已由 triage 得到：不为同一件事付两次钱。
          reuse: true,
          budget: budgetLimits(db, "ready", deps.config.limits),
        },
      );
    } catch (error) {
      return await handleContractFailure(
        { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
        error,
        { repo: job.repo, number: issueNumber, jobId: job.id, kind: "ready", directory: scratch, phase },
      );
    }
    phase("intent", `${classification.intent} (${classification.confidence}, reused=${classification.reused})`);

    // 当日额度已经用完时，连 checkout 都不去取。
    const capped = await precheckDailyCap(
      { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
      { db, limits: deps.config.limits, now: now(), repo: job.repo, number: issueNumber, jobId: job.id, kind: "ready", phase },
    );
    if (capped) return { status: "expired", reason: "daily-cap", directory: undefined };

    const baseRef = repoConfig.baseBranch ?? (await getRepoDefaultBranch(deps.github, job.repo));

    if (classification.intent !== "question") {
      if (!repoConfig.ready.implement.enabled) return { status: "skipped", reason: "implement-disabled" };
      return await runImplement(deps, { job, run: { db, logger, signal: ctx.signal }, issue, baseRef, phase });
    }

    const workspace = await deps.workspace.base({ repo: job.repo, baseRef, jobId: job.id });
    phase("workspace-ready", `${workspace.path} @ ${baseRef} (${workspace.baseSha.slice(0, 7)})`);

    try {
      let result: WorkResult;
      let sessionId: string;
      let cost: SessionCost = null;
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
            budget: budgetLimits(db, "ready", deps.config.limits),
          },
        );
        result = run.value;
        sessionId = run.sessionId;
        cost = run.cost;
      } catch (error) {
        return await handleContractFailure(
          { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
          error,
          { repo: job.repo, number: issueNumber, jobId: job.id, kind: "ready", directory: workspace.path, phase },
        );
      }
      phase("answered", `outcome=${result.outcome}`);

      const marker = commentMarker(job.id);
      const commentBody = buildReplyComment(result);
      const body = `${commentBody}\n\n_${sessionFooter({ model: deps.model, cost, sessionId })}_\n\n${marker}`;

      if (deps.config.dryRun) {
        logger.info("作业：dry run，答复未发布", {
          repo: job.repo,
          issue: issueNumber,
          outcome: result.outcome,
          body: body.slice(0, 400),
        });
        phase("dry-run-publish", `${result.outcome}, ${body.length} chars`);
        return { status: "skipped", reason: "dry-run", sessionId, directory: workspace.path };
      }

      const existing = await listIssueComments(deps.github, { repo: job.repo, number: issueNumber });
      if (hasCommentMarker(existing, marker)) {
        phase("comment-already-present");
        return { status: "succeeded", reason: "already-answered", sessionId, directory: workspace.path };
      }

      await deps.writes.run(() =>
        createIssueComment(deps.github, { repo: job.repo, number: issueNumber, body }),
      );
      phase("comment-posted");
      return { status: "succeeded", reason: "answered", sessionId, directory: workspace.path };
    } finally {
      await deps.workspace.remove(workspace, logger).catch((error: unknown) => {
        logger.warn("作业：worktree 清理失败", { path: workspace.path, error });
      });
    }
  };
}
