// W2 triage 流程：分类 issue 后按闭集打 label、按需创建缺失 label，最后发可选的说明评论。
// 分类逻辑在 classify.ts；这里的写入一律附加式，只增不减。
import type { Config } from "../config.ts";
import type { GitHubClient } from "../github/client.ts";
import {
  addIssueLabels,
  commentMarker,
  createIssueComment,
  createRepoLabel,
  getIssue,
  hasCommentMarker,
  listIssueComments,
  listRepoLabels,
} from "../github/issues.ts";
import type { WriteQueue } from "../github/writeQueue.ts";
import { issueBodyHash } from "../business-keys.ts";
import type { ScratchDirProvider } from "../workspace/scratch.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/db.ts";
import { countStartedJobsSince } from "../store/issueState.ts";
import { classifyIssue } from "./classify.ts";
import { handleContractFailure } from "./budget-notice.ts";
import { budgetLimits } from "./session-run.ts";
import type { JobHandler, JobOutcome } from "./types.ts";

export interface TriageJobDeps {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  runtime: BotSessionRuntime;
  /** 纯文本会话的目录：triage 从不需要仓库代码。 */
  scratchDir: ScratchDirProvider;
  model?: ModelRef;
  now?: () => number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * W2 —— 分类一个 issue 并打 label（design §7）。
 *
 * 分类本身放在 `classify.ts`，因为 `ready` 流程需要同一个答案
 *（设计：一份实现，两条流程就不会对"这是什么 issue"给出不同说法）。
 *
 * 写入纪律：label 只增不减，始终落在配置的闭集内，且只打既被允许、又确实缺失的那些（design §8.4）。
 */
export function createTriageHandler(deps: TriageJobDeps): JobHandler {
  const now = deps.now ?? Date.now;

  return async (job, ctx): Promise<JobOutcome> => {
    const { db, logger } = ctx;
    const repoConfig = deps.config.repos[job.repo];
    if (!repoConfig) return { status: "skipped", reason: `repo-not-configured:${job.repo}` };
    if (!repoConfig.triage.enabled) return { status: "skipped", reason: "triage-disabled" };

    const issueNumber = job.targetNumber;
    const phase = (kind: string, detail?: string) => appendJobEvent(db, job.id, kind, detail, now());

    const issue = await getIssue(deps.github, job.repo, issueNumber);
    phase("fetched-issue", `#${issue.number} ${issue.state} labels=[${issue.labels.join(",")}]`);

    if (issue.isPullRequest) return { status: "skipped", reason: "issue-is-pull-request" };
    if (issue.state !== "open") return { status: "skipped", reason: `issue-${issue.state}` };
    if (issue.locked) return { status: "skipped", reason: "locked" };

    // 路由已经按 payload 过了一道闸门；这里用最新数据再查一遍。
    const allowedAssociations = repoConfig.triage.allowedAssociations;
    if (allowedAssociations.length > 0 && !allowedAssociations.includes(issue.authorAssociation)) {
      return { status: "skipped", reason: `association-not-allowed:${issue.authorAssociation}` };
    }

    const since = now() - DAY_MS;
    const triagedToday = countStartedJobsSince(db, { repo: job.repo, kind: "triage", since });
    logger.debug("作业：triage 每日额度预检", {
      repo: job.repo,
      issue: issueNumber,
      count: triagedToday,
      max: repoConfig.triage.maxPerDay,
    });
    if (triagedToday > repoConfig.triage.maxPerDay) {
      return { status: "skipped", reason: `daily-cap:${triagedToday}` };
    }

    const repoLabels = await listRepoLabels(deps.github, job.repo);
    const repoLabelNames = new Set(repoLabels.map((label) => label.name));
    const configured = Object.entries(repoConfig.triage.labels).map(([name, definition]) => ({
      name,
      ...(definition.description ? { description: definition.description } : {}),
    }));
    const missingConfigured = configured.filter((label) => !repoLabelNames.has(label.name));

    if (deps.config.dryRun && missingConfigured.length > 0) {
      logger.info("作业：dry run，本会创建仓库里缺失的 label", {
        repo: job.repo,
        labels: missingConfigured.map((label) => label.name),
      });
    }

    const creatable = repoConfig.triage.createMissingLabels && !deps.config.dryRun;
    const allowed = new Set(
      configured.filter((label) => repoLabelNames.has(label.name) || creatable).map((label) => label.name),
    );
    phase("labels-resolved", `allowed=[${[...allowed].join(",")}] current=[${issue.labels.join(",")}]`);
    logger.debug("作业：triage label 集合判定", {
      repo: job.repo,
      issue: issueNumber,
      configured: configured.map((label) => label.name),
      missingInRepo: missingConfigured.map((label) => label.name),
      creatable,
      allowed: [...allowed],
    });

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
          // hash 描述的是我们实际分类的内容，而不是把我们叫醒的那份 payload。
          bodyHash: issueBodyHash(issue.title, issue.body),
          directory: scratch,
          allowedLabels: configured,
          minConfidence: repoConfig.triage.minConfidence,
          budget: budgetLimits(db, "triage", deps.config.limits),
        },
      );
    } catch (error) {
      return await handleContractFailure(
        { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
        error,
        { repo: job.repo, number: issueNumber, jobId: job.id, kind: "triage", directory: scratch, phase },
      );
    }

    const sessionId = classification.sessionId;
    const accepted = classification.acceptedLabels.filter((label) => allowed.has(label));
    let toApply = accepted;

    if (toApply.length === 0 && classification.confidence < repoConfig.triage.minConfidence) {
      const fallback = repoConfig.triage.fallbackLabel;
      if (repoLabelNames.has(fallback)) toApply = [fallback];
      else logger.info("作业：置信度低，且 fallback label 不存在", { repo: job.repo, fallback });
    }

    const missing = toApply.filter((label) => !issue.labels.includes(label));
    phase(
      "planned",
      `intent=${classification.intent} confidence=${classification.confidence} apply=[${missing.join(",")}] rejected=[${classification.rejectedLabels.join(",")}]`,
    );
    logger.debug("作业：triage 计划动作", {
      repo: job.repo,
      issue: issueNumber,
      jobId: job.id,
      intent: classification.intent,
      confidence: classification.confidence,
      reused: classification.reused,
      accepted,
      alreadyApplied: accepted.filter((label) => issue.labels.includes(label)),
      willApply: missing,
      rejected: classification.rejectedLabels,
      willComment: Boolean(classification.comment) && repoConfig.triage.postComment,
    });

    const commentBody = deps.config.dryRun ? null : (classification.comment ?? null);
    if (deps.config.dryRun) {
      logger.info("作业：dry run，label 未打上", {
        repo: job.repo,
        issue: issueNumber,
        intent: classification.intent,
        confidence: classification.confidence,
        wouldApply: missing,
        rejected: classification.rejectedLabels,
      });
      phase("dry-run-publish", `${missing.length} labels, comment=${classification.comment ? "yes" : "no"}`);
      return { status: "skipped", reason: "dry-run", sessionId, directory: scratch };
    }

    if (missing.length > 0) {
      const toCreate = missing.filter((label) => !repoLabelNames.has(label));
      logger.debug("作业：triage 应用 label", {
        repo: job.repo,
        issue: issueNumber,
        apply: missing,
        create: toCreate,
      });
      // 只创建即将要打的 label：把所有"配置了但仓库里没有"的 label 都建出来会污染仓库的 label 空间
      //（design §7 W2）。
      for (const name of toCreate) {
        const definition = repoConfig.triage.labels[name];
        await deps.writes.run(`label-create:${job.repo}:${name}`, () =>
          createRepoLabel(deps.github, job.repo, {
            name,
            ...(definition?.color ? { color: definition.color } : {}),
            ...(definition?.description ? { description: definition.description } : {}),
          }),
        );
      }
      await deps.writes.run(`labels:${job.repo}#${issueNumber}`, () =>
        addIssueLabels(deps.github, job.repo, issueNumber, missing),
      );
      phase("labels-applied", missing.join(","));
    }

    if (commentBody && repoConfig.triage.postComment) {
      const marker = commentMarker(job.id);
      const existing = await listIssueComments(deps.github, { repo: job.repo, number: issueNumber });
      if (!hasCommentMarker(existing, marker)) {
        await deps.writes.run(`comment:${job.repo}#${issueNumber}`, () =>
          createIssueComment(deps.github, {
            repo: job.repo,
            number: issueNumber,
            body: `${commentBody}\n\n${marker}`,
          }),
        );
        phase("comment-posted");
      } else {
        logger.debug("作业：triage 说明评论已存在，跳过", {
          repo: job.repo,
          issue: issueNumber,
          jobId: job.id,
        });
      }
    }

    if (sessionId) deps.runtime.forget(sessionId);
    return { status: "succeeded", sessionId, directory: scratch };
  };
}
