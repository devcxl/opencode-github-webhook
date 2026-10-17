import { readyKey, reviewKey } from "../business-keys.ts";
import type { Config } from "../config.ts";
import { KIND_PRIORITY } from "../store/jobs.ts";

/** An open pull request as the reconcile snapshot sees it. */
export interface SnapshotPullRequest {
  number: number;
  headSha: string;
  draft: boolean;
  fromFork: boolean;
  changedFiles: number;
  changedLines: number;
}

/** An open issue that carries the `ready` label, plus who applied it. */
export interface SnapshotReadyIssue {
  number: number;
  bodyHash: string;
  /** Login of whoever applied the label, or null when the timeline did not say. */
  labelActor: string | null;
}

export interface ReconcileSnapshot {
  repo: string;
  pulls: SnapshotPullRequest[];
  readyIssues: SnapshotReadyIssue[];
  /**
   * Every dedupe key that already has a job behind it, with that job's status.
   *
   * This is intentionally *every* status, not only queued/running/succeeded: reconcile creating a
   * new job for a key whose job just failed would retry a doomed piece of work on every cycle —
   * an unattended cost loop. Terminal failures are re-attempted by the operator instead (RPC
   * `retry`, or editing the issue so the content hash changes).
   */
  knownJobs: { dedupeKey: string; status: string }[];
  /** Task kinds this process can actually run; anything else must not be queued. */
  availableKinds: string[];
}

export interface ReconcileRequest {
  kind: "review" | "ready";
  repo: string;
  targetNumber: number;
  dedupeKey: string;
  priority: number;
  reason: string;
  /**
   * Who authorised this work, when the kind needs it. A ready job is authorised by the label, and
   * the handler re-checks that login's permission — without it the job is skipped as `no-actor`,
   * which is what a reconcile cycle looks like when it cannot name the person behind the label.
   */
  actor?: string;
}

export interface SkippedTarget {
  target: string;
  reason: string;
}

export interface ReconcilePlan {
  requests: ReconcileRequest[];
  skipped: SkippedTarget[];
}

/**
 * Decide what was missed while nobody was watching (design §9.4).
 *
 * Pure on purpose: the caller fetches a snapshot and executes the plan, so every rule about "what
 * counts as missed work" is testable without a network, a database or a model.
 *
 * Two rules are easy to get wrong and are the point of this function:
 * - a job that already exists (queued, running, or succeeded) is never queued again — the dedupe
 *   key is the business identity of the work (`review:{repo}#{n}@{head}`, `ready:{repo}#{n}@{hash}`);
 * - only kinds this process can run are queued, so a reconcile cycle cannot fill the queue with
 *   jobs that would immediately be skipped as "no handler".
 */
export function planReconciliation(input: { snapshot: ReconcileSnapshot; config: Config }): ReconcilePlan {
  const { snapshot, config } = input;
  const requests: ReconcileRequest[] = [];
  const skipped: SkippedTarget[] = [];
  const handled = new Map(snapshot.knownJobs.map((job) => [job.dedupeKey, job.status]));
  const canRun = (kind: string) => snapshot.availableKinds.includes(kind);

  const repoConfig = config.repos[snapshot.repo];
  if (!repoConfig) return { requests, skipped: [{ target: snapshot.repo, reason: "repo-not-configured" }] };

  if (repoConfig.review.enabled && canRun("review")) {
    for (const pull of snapshot.pulls) {
      const target = `${snapshot.repo}#${pull.number}`;
      const dedupeKey = reviewKey(snapshot.repo, pull.number, pull.headSha);

      if (pull.draft) skipped.push({ target, reason: "draft" });
      else if (pull.fromFork && !repoConfig.allowForks) skipped.push({ target, reason: "fork-not-allowed" });
      else if (pull.changedFiles > repoConfig.review.maxChangedFiles) {
        skipped.push({ target, reason: `too-many-files:${pull.changedFiles}` });
      } else if (pull.changedLines > repoConfig.review.maxDiffLines) {
        skipped.push({ target, reason: `diff-too-large:${pull.changedLines}` });
      } else if (handled.has(dedupeKey)) skipped.push({ target, reason: `job-${handled.get(dedupeKey)}` });
      else {
        requests.push({
          kind: "review",
          repo: snapshot.repo,
          targetNumber: pull.number,
          dedupeKey,
          priority: KIND_PRIORITY.review ?? 20,
          reason: `unreviewed-head:${pull.headSha.slice(0, 7)}`,
        });
      }
    }
  }

  if (canRun("ready")) {
    for (const issue of snapshot.readyIssues) {
      const target = `${snapshot.repo}#${issue.number}`;
      const dedupeKey = readyKey(snapshot.repo, issue.number, issue.bodyHash);

      if (!issue.labelActor) skipped.push({ target, reason: "no-label-actor" });
      else if (handled.has(dedupeKey)) skipped.push({ target, reason: `job-${handled.get(dedupeKey)}` });
      else {
        requests.push({
          kind: "ready",
          repo: snapshot.repo,
          targetNumber: issue.number,
          dedupeKey,
          priority: KIND_PRIORITY.ready ?? 30,
          reason: `ready-label-by:${issue.labelActor}`,
          actor: issue.labelActor,
        });
      }
    }
  }

  return { requests, skipped };
}
