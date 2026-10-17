// W3 ready 流程的入口：先鉴权（`ready` label 即人工批准），再用共用分类判断意图——
// question 走答复评论，其余走 implement；开工前先过每日预算预检。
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
import { buildReplyPrompt, REPLY_RETRY_PROMPT } from "../prompt/reply.ts";
import { issueBodyHash } from "../business-keys.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/db.ts";
import { handleContractFailure, precheckDailyCap } from "./budget-notice.ts";
import { budgetLimits, runContractSession } from "./session-run.ts";
import { sessionFooter } from "./session-footer.ts";
import { classifyIssue } from "./classify.ts";
import type { JobHandler, JobOutcome } from "./types.ts";
import type { BaseWorkspace } from "../workspace/provision.ts";
import type { ScratchDirProvider } from "../workspace/scratch.ts";
import type { TestRunResult } from "../workspace/test-run.ts";
import { runImplement } from "./implement.ts";
import { buildReplyComment, type Publisher } from "./publish.ts";

export interface ReadyJobDeps {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  runtime: BotSessionRuntime;
  /** 分类会话用的目录；答复本身在 checkout 里跑。 */
  scratchDir: ScratchDirProvider;
  provisionBase: (request: {
    repo: string;
    baseRef: string;
    jobId: string;
    createBranch?: string;
    /** 复用操作者的 clone / 非默认 remote，和 review 流程的做法一致。 */
    localPath?: string;
    remoteUrl?: string;
  }) => Promise<BaseWorkspace>;
  /** 运行仓库配置的测试命令（脱敏环境由宿主提供）。 */
  runTests: (input: { command: string; cwd: string }) => Promise<TestRunResult>;
  publisher: Publisher;
  removeWorkspace: (workspace: BaseWorkspace, logger: import("../log.ts").Logger) => Promise<void>;
  model?: ModelRef;
  now?: () => number;
}

/**
 * W3 —— 处理维护者用 `ready` label 授权的 issue（design §7）。
 *
 * 顺序就是这个 handler 的关键：
 *   1. 谁在要求？—— 先做权威的权限查询，此时任何会话都还不存在；
 *   2. 这是什么 issue？—— 用共用分类（结果还新鲜就直接复用）；
 *   3. 到这一步才开始干活。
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

    // 先鉴权：未授权的 actor 不该引发一次模型调用，更别说一个会话
    //（design §8.1 —— label 即人工批准，所以必须查是谁打的）。
    const allowlisted = repoConfig.ready.allowedUsers.includes(actor);
    let permission: RepoPermission | "allowlisted" = "allowlisted";
    if (!allowlisted) {
      permission = await getCollaboratorPermission(deps.github, job.repo, actor);
      if (!repoConfig.ready.allowedPermissions.includes(permission as RepoPermission)) {
        logger.debug("作业：ready 的 actor 未获授权，跳过", {
          repo: job.repo,
          issue: issueNumber,
          jobId: job.id,
          actor,
          permission,
          allowed: repoConfig.ready.allowedPermissions,
        });
        return { status: "skipped", reason: `actor-not-authorized:${actor}:${permission}` };
      }
    }
    phase("authorized", `${actor} (${permission})`);
    logger.debug("作业：ready 授权判定", {
      repo: job.repo,
      issue: issueNumber,
      jobId: job.id,
      actor,
      allowlisted,
      permission,
    });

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
    logger.debug("作业：ready 按意图分流", {
      repo: job.repo,
      issue: issueNumber,
      jobId: job.id,
      intent: classification.intent,
      confidence: classification.confidence,
      reused: classification.reused,
      path: classification.intent === "question" ? "reply" : "implement",
    });

    // 当日额度已经用完时，连 checkout 都不去取。
    const capped = await precheckDailyCap(
      { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
      { db, limits: deps.config.limits, now: now(), repo: job.repo, number: issueNumber, jobId: job.id, kind: "ready", phase },
    );
    if (capped) return { status: "expired", reason: "daily-cap", directory: undefined };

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
          publisher: deps.publisher,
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
      const cost = await deps.runtime.cost(sessionId).catch(() => null);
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
        logger.debug("作业：ready 答复已存在，跳过", {
          repo: job.repo,
          issue: issueNumber,
          jobId: job.id,
        });
        phase("comment-already-present");
        return { status: "succeeded", reason: "already-answered", sessionId, directory: workspace.path };
      }

      await deps.writes.run(`reply:${job.repo}#${issueNumber}`, () =>
        createIssueComment(deps.github, { repo: job.repo, number: issueNumber, body }),
      );
      phase("comment-posted");
      deps.runtime.forget(sessionId);
      return { status: "succeeded", reason: "answered", sessionId, directory: workspace.path };
    } finally {
      await deps.removeWorkspace(workspace, logger).catch((error: unknown) => {
        logger.warn("作业：worktree 清理失败", { path: workspace.path, error });
      });
    }
  };
}
