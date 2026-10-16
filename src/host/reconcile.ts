import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { GitHubClient } from "../core/github/client.ts";
import { fetchOpenPullRequests, fetchReadyIssues } from "../core/github/reconcile.ts";
import type { Logger } from "../core/log.ts";
import { planReconciliation, type ReconcileRequest, type SkippedTarget, type SnapshotReadyIssue, type SnapshotPullRequest } from "../core/reconcile/plan.ts";
import { enqueueJob, listJobKeysWithStatus, recoverStaleRunning } from "../core/store/jobs.ts";
import { upsertSyncState } from "../core/store/syncState.ts";

export interface ReconcileReport {
  repo: string;
  queued: ReconcileRequest[];
  skipped: SkippedTarget[];
  recovered: { requeued: number; failed: number };
  /** Requests that lost a race with another instance (the job was already there). */
  raced: string[];
}

export interface Reconciler {
  start(): void;
  stop(): void;
  /** One cycle now; used at load, by the timer, and by tests. */
  runOnce(): Promise<ReconcileReport[]>;
}

/**
 * Catch up on what happened while nobody was listening (design §9.4).
 *
 * The plugin's ingress is not always up (it needs an active location, docs/research §C4) and GitHub
 * never redelivers, so a cycle asks "what open work has no job behind it?" rather than "what was
 * missed". It runs at load and then on a timer; a dry run prints the plan instead of queueing it.
 */
export function createReconciler(options: {
  config: Config;
  db: Database;
  logger: Logger;
  github: GitHubClient;
  availableKinds: string[];
  isPaused?: () => boolean;
  now?: () => number;
  /** Test seams: the snapshot fetchers. */
  fetchPulls?: (repo: string) => Promise<SnapshotPullRequest[]>;
  fetchReady?: (repo: string) => Promise<SnapshotReadyIssue[]>;
}): Reconciler {
  const now = options.now ?? Date.now;
  const logger = options.logger;
  const fetchPulls = options.fetchPulls ?? ((repo: string) => fetchOpenPullRequests(options.github, repo));
  const fetchReady =
    options.fetchReady ??
    ((repo: string) => {
      const readyLabel = options.config.repos[repo]?.ready.label ?? "ready";
      return fetchReadyIssues(options.github, { repo, label: readyLabel });
    });

  let timer: ReturnType<typeof setInterval> | null = null;

  const runOnce = async (): Promise<ReconcileReport[]> => {
    const reports: ReconcileReport[] = [];
    if (options.config.reconcile.enabled === false) return reports;
    if (options.isPaused?.()) {
      logger.debug("reconcile skipped: the worker is paused");
      return reports;
    }
    if (Object.keys(options.config.repos).length === 0) return reports;

    for (const repo of Object.keys(options.config.repos)) {
      try {
        const [pulls, readyIssues] = await Promise.all([fetchPulls(repo), fetchReady(repo)]);
        const snapshot = {
          repo,
          pulls,
          readyIssues,
          knownJobs: listJobKeysWithStatus(options.db),
          availableKinds: options.availableKinds,
        };
        const plan = planReconciliation({ snapshot, config: options.config });
        const raced: string[] = [];
        const queued: ReconcileRequest[] = [];

        for (const request of plan.requests) {
          if (options.config.dryRun) continue;
          const { inserted } = enqueueJob(options.db, {
            id: `rec-${repo.replace("/", "__")}-${request.kind}-${request.targetNumber}-${now()}`,
            deliveryId: null,
            kind: request.kind,
            repo: request.repo,
            targetNumber: request.targetNumber,
            headSha: request.kind === "review" ? request.dedupeKey.split("@").at(-1) ?? null : null,
            dedupeKey: request.dedupeKey,
            // `sender` is what the ready handler authorises against; it comes from the issue
            // timeline (GitHub's own record of who applied the label), never from the model.
            payload: JSON.stringify({
              source: "reconcile",
              reason: request.reason,
              ...(request.actor ? { sender: { login: request.actor } } : {}),
            }),
            priority: request.priority,
          });
          if (inserted) queued.push(request);
          else raced.push(request.dedupeKey);
        }

        // Zombies: a job left running by a process that died is either retried or given up on.
        const recovered = options.config.dryRun
          ? { requeued: 0, failed: 0 }
          : recoverStaleRunning(options.db, { now: now() });
        upsertSyncState(options.db, {
          repo,
          prCursor: pulls.reduce((max, pull) => Math.max(max, pull.number), 0).toString(),
          issueCursor: readyIssues.reduce((max, issue) => Math.max(max, issue.number), 0).toString(),
          reconciledAt: now(),
        });

        const report: ReconcileReport = { repo, queued, skipped: plan.skipped, recovered, raced };
        reports.push(report);

        // `planned` is what the snapshot says is missing; `queued` is what this cycle actually
        // wrote. In a dry run nothing is written, so `planned` is the whole point of the report.
        logger.info(options.config.dryRun ? "dry run: reconcile plan" : "reconcile cycle done", {
          repo,
          openPulls: pulls.length,
          readyIssues: readyIssues.length,
          planned: plan.requests.map((request) => `${request.kind}#${request.targetNumber} (${request.reason})`),
          queued: queued.map((request) => `${request.kind}#${request.targetNumber}`),
          skipped: plan.skipped.map((entry) => `${entry.target} (${entry.reason})`),
          raced: raced.length,
          recovered,
        });
      } catch (error) {
        logger.error("reconcile cycle failed for this repository", { repo, error });
      }
    }

    return reports;
  };

  return {
    start() {
      if (timer) return;
      if (options.config.reconcile.enabled === false) {
        logger.info("reconcile is disabled by configuration");
        return;
      }
      void runOnce().catch((error) => logger.error("initial reconcile failed", { error }));
      timer = setInterval(() => {
        void runOnce().catch((error) => logger.error("reconcile cycle failed", { error }));
      }, options.config.reconcile.intervalMs);
      logger.info("reconcile scheduled", { intervalMs: options.config.reconcile.intervalMs });
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    runOnce,
  };
}
