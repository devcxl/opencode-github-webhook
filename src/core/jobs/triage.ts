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
import { issueBodyHash } from "../router/route.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/db.ts";
import { countStartedJobsSince } from "../store/issueState.ts";
import { classifyIssue } from "./classify.ts";
import { publishBudgetNotice } from "./budget-notice.ts";
import { ContractSessionError } from "./session-run.ts";
import type { JobHandler, JobOutcome } from "./types.ts";

/** Stable per-repository directory for text-only sessions (see core/workspace/scratch.ts). */
export type ScratchDirProvider = (input: { repo: string }) => Promise<string>;

export interface TriageJobDeps {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  runtime: BotSessionRuntime;
  /** Directory for a text-only session: triage never needs repository code. */
  scratchDir: ScratchDirProvider;
  model?: ModelRef;
  now?: () => number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * W2 — classify an issue and apply labels (design §7).
 *
 * The classification itself lives in `classify.ts` because the `ready` flow needs the same answer
 * (design: one implementation, so the two flows cannot disagree about what an issue is).
 *
 * Write discipline: labels are additive, always inside the configured closed set, only when they
 * are both allowed and missing; nothing is ever removed (design §8.4).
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

    // The router already applied the gate from the payload; here it is re-checked against fresh data.
    const allowedAssociations = repoConfig.triage.allowedAssociations;
    if (allowedAssociations.length > 0 && !allowedAssociations.includes(issue.authorAssociation)) {
      return { status: "skipped", reason: `association-not-allowed:${issue.authorAssociation}` };
    }

    const since = now() - DAY_MS;
    const triagedToday = countStartedJobsSince(db, { repo: job.repo, kind: "triage", since });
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
      logger.info("dry run: labels missing from the repository would be created", {
        repo: job.repo,
        labels: missingConfigured.map((label) => label.name),
      });
    }

    const creatable = repoConfig.triage.createMissingLabels && !deps.config.dryRun;
    const allowed = new Set(
      configured.filter((label) => repoLabelNames.has(label.name) || creatable).map((label) => label.name),
    );
    phase("labels-resolved", `allowed=[${[...allowed].join(",")}] current=[${issue.labels.join(",")}]`);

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
          // The hash describes the content we actually classified, not the payload that woke us up.
          bodyHash: issueBodyHash(issue.title, issue.body),
          directory: scratch,
          allowedLabels: configured,
          minConfidence: repoConfig.triage.minConfidence,
          budget: {
            db,
            kind: "triage",
            perJobUsd: deps.config.limits.perJobUsd,
            dailyUsd: deps.config.limits.dailyUsd,
            perJobTokens: deps.config.limits.perJobTokens,
            dailyTokens: deps.config.limits.dailyTokens,
          },
        },
      );
    } catch (error) {
      if (error instanceof ContractSessionError) {
        if (error.reason === "budget" || error.reason === "daily-cap") {
          await publishBudgetNotice(
            { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
            {
              repo: job.repo,
              number: issueNumber,
              jobId: job.id,
              reason: error.reason,
              kind: "triage",
              ...(error.reason === "budget" ? { spend: error.spend } : { daily: error.spend }),
            },
          );
          phase("budget-notice");
        }
        return { status: error.status, reason: error.reason, sessionId: error.sessionId, worktree: scratch };
      }
      throw error;
    }

    const sessionId = classification.sessionId;
    const accepted = classification.acceptedLabels.filter((label) => allowed.has(label));
    let toApply = accepted;

    if (toApply.length === 0 && classification.confidence < repoConfig.triage.minConfidence) {
      const fallback = repoConfig.triage.fallbackLabel;
      if (repoLabelNames.has(fallback)) toApply = [fallback];
      else logger.info("low confidence and the fallback label does not exist", { repo: job.repo, fallback });
    }

    const missing = toApply.filter((label) => !issue.labels.includes(label));
    phase(
      "planned",
      `intent=${classification.intent} confidence=${classification.confidence} apply=[${missing.join(",")}] rejected=[${classification.rejectedLabels.join(",")}]`,
    );

    const commentBody = deps.config.dryRun ? null : (classification.comment ?? null);
    if (deps.config.dryRun) {
      logger.info("dry run: labels not applied", {
        repo: job.repo,
        issue: issueNumber,
        intent: classification.intent,
        confidence: classification.confidence,
        wouldApply: missing,
        rejected: classification.rejectedLabels,
      });
      phase("dry-run-publish", `${missing.length} labels, comment=${classification.comment ? "yes" : "no"}`);
      return { status: "skipped", reason: "dry-run", sessionId, worktree: scratch };
    }

    if (missing.length > 0) {
      // Create only the labels we are about to apply: creating every configured-but-absent label
      // would pollute the repository's label space (design §7 W2).
      for (const name of missing.filter((label) => !repoLabelNames.has(label))) {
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
      }
    }

    if (sessionId) deps.runtime.forget(sessionId);
    return { status: "succeeded", sessionId, worktree: scratch };
  };
}
