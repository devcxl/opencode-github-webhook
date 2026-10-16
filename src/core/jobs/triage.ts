import type { Config } from "../config.ts";
import type { GitHubClient } from "../github/client.ts";
import type { WriteQueue } from "../github/writeQueue.ts";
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
import type { Logger } from "../log.ts";
import { parseContract } from "../output/parse.ts";
import { triageResult, type TriageLabel } from "../output/schema.ts";
import { readOnlyPermissions } from "../policy/permissions.ts";
import { buildTriagePrompt, TRIAGE_RETRY_PROMPT } from "../prompt/triage.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/db.ts";
import { countStartedJobsSince, upsertIssueState } from "../store/issueState.ts";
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

/** Keep only the labels the agent is allowed to use and that reach the confidence bar. */
export function selectLabels(
  proposed: readonly TriageLabel[],
  allowed: ReadonlySet<string>,
  minConfidence: number,
): { accepted: string[]; rejected: string[] } {
  const accepted: string[] = [];
  const rejected: string[] = [];
  for (const label of proposed) {
    if (!allowed.has(label.name) || label.confidence < minConfidence) rejected.push(label.name);
    else if (!accepted.includes(label.name)) accepted.push(label.name);
  }
  return { accepted, rejected };
}

/**
 * W2 — classify an issue and apply labels (design §7).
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
    let sessionId: string | undefined;
    {
      const session = await deps.runtime.createSession({
        title: `Triage issue #${issueNumber} — ${job.repo}`,
        agent: deps.config.agents.triage,
        directory: scratch,
        metadata: {
          source: "github-webhook",
          jobId: job.id,
          kind: "triage",
          repo: job.repo,
          number: issueNumber,
        },
        permissions: readOnlyPermissions(),
        model: deps.model,
      });
      sessionId = session.id;
      phase("session-created", session.id);

      if (!(await deps.runtime.ensureLocationActive(scratch))) {
        return { status: "failed", reason: "guard-not-active", sessionId, worktree: scratch };
      }
      phase("guard-active");

      await deps.runtime.prompt(
        sessionId,
        buildTriagePrompt({
          repo: job.repo,
          number: issueNumber,
          title: issue.title,
          body: issue.body,
          author: issue.authorLogin,
          authorAssociation: issue.authorAssociation,
          commentCount: issue.comments,
          allowedLabels: configured,
          currentLabels: issue.labels,
          minConfidence: repoConfig.triage.minConfidence,
        }),
      );
      phase("prompted");

      const waitMs = deps.config.limits.triageTimeoutMs;
      if ((await deps.runtime.wait(sessionId, { timeoutMs: waitMs })) === "timeout") {
        await deps.runtime.interrupt(sessionId);
        return { status: "expired", reason: "session-timeout", sessionId, worktree: scratch };
      }
      phase("idle");

      let parsed = parseContract((await deps.runtime.waitForAssistantText(sessionId, { since: null })) ?? "", triageResult);
      if (!parsed.ok) {
        logger.warn("triage output did not match the contract; asking once more", { errors: parsed.errors });
        const previous = deps.runtime.lastAssistantMessageId(sessionId);
        await deps.runtime.prompt(sessionId, TRIAGE_RETRY_PROMPT(parsed.errors));
        if ((await deps.runtime.wait(sessionId, { timeoutMs: Math.min(waitMs, 5 * 60 * 1000) })) === "timeout") {
          await deps.runtime.interrupt(sessionId);
          return { status: "expired", reason: "session-timeout-retry", sessionId, worktree: scratch };
        }
        parsed = parseContract((await deps.runtime.waitForAssistantText(sessionId, { since: previous })) ?? "", triageResult);
        if (!parsed.ok) return { status: "failed", reason: "invalid-output", sessionId, worktree: scratch };
      }

      const result = parsed.value!;
      const { accepted, rejected } = selectLabels(result.labels, allowed, repoConfig.triage.minConfidence);
      let toApply = accepted;

      if (toApply.length === 0 && result.confidence < repoConfig.triage.minConfidence) {
        const fallback = repoConfig.triage.fallbackLabel;
        if (repoLabelNames.has(fallback)) toApply = [fallback];
        else logger.info("low confidence and the fallback label does not exist", { repo: job.repo, fallback });
      }

      const missing = toApply.filter((label) => !issue.labels.includes(label));
      phase("planned", `intent=${result.intent} confidence=${result.confidence} apply=[${missing.join(",")}] rejected=[${rejected.join(",")}]`);

      const commentBody = deps.config.dryRun ? null : (result.comment ?? null);
      if (deps.config.dryRun) {
        logger.info("dry run: labels not applied", {
          repo: job.repo,
          issue: issueNumber,
          intent: result.intent,
          confidence: result.confidence,
          wouldApply: missing,
          rejected,
        });
        upsertIssueState(
          db,
          {
            repo: job.repo,
            number: issueNumber,
            intent: result.intent,
            confidence: result.confidence,
            bodyHash: job.dedupeKey.split("@").at(-1) ?? "",
          },
          now(),
        );
        phase("dry-run-publish", `${missing.length} labels, comment=${result.comment ? "yes" : "no"}`);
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

      upsertIssueState(
        db,
        {
          repo: job.repo,
          number: issueNumber,
          intent: result.intent,
          confidence: result.confidence,
          bodyHash: job.dedupeKey.split("@").at(-1) ?? "",
        },
        now(),
      );
      deps.runtime.forget(sessionId);
      return { status: "succeeded", sessionId, worktree: scratch };
    }
  };
}
