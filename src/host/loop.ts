import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import type { JobHandler, JobOutcome } from "../core/jobs/types.ts";
import { appendJobEvent } from "../core/store/db.ts";
import { claimNextJob, finishJob, recoverStaleRunning, rescheduleJob, type Job } from "../core/store/jobs.ts";

export interface WorkerLoop {
  start(): void;
  stop(): Promise<void>;
  /** One claim/execute cycle; returns true when a job was processed. Used by tests. */
  runOnce(): Promise<boolean>;
  pause(): void;
  resume(): void;
  readonly paused: boolean;
}

const IDLE_DELAY_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Serial job pump. Several plugin instances may share the database, so each cycle claims through a
 * single atomic UPDATE (design §9.1); an instance that loses the race simply finds no job.
 */
export function createWorkerLoop(options: {
  config: Config;
  db: Database;
  logger: Logger;
  handlers?: Record<string, JobHandler>;
  now?: () => number;
}): WorkerLoop {
  const { config, db, logger } = options;
  const handlers = options.handlers ?? {};
  const now = options.now ?? Date.now;

  const abort = new AbortController();
  let paused = false;
  let running = false;
  let stopping = false;

  const processJob = async (job: Job): Promise<JobOutcome> => {
    const handler = handlers[job.kind];
    if (!handler) {
      logger.warn("no handler for job kind; job skipped", { jobId: job.id, kind: job.kind });
      return { status: "skipped", reason: `no-handler:${job.kind}` };
    }
    return handler(job, { db, config, logger, signal: abort.signal });
  };

  const runCycle = async (): Promise<boolean> => {
    const job = claimNextJob(db, now());
    if (!job) return false;

    const jobLogger = logger.child({ jobId: job.id, kind: job.kind, repo: job.repo });
    jobLogger.info("job claimed", { targetNumber: job.targetNumber, attempts: job.attempts });
    appendJobEvent(db, job.id, "claimed", `attempt ${job.attempts}`, now());

    try {
      const outcome = await processJob(job);

      // A session *timeout* is usually provider flakiness, not a bad job: retry it once, bounded by
      // limits.maxAttempts. A budget stop is the opposite — it would breach again, and retrying it
      // just spends more (observed live) — so only timeouts are retried (design §9.3).
      const retryable = outcome.status === "expired" && (outcome.reason ?? "").startsWith("session-timeout");
      if (retryable && job.attempts < config.limits.maxAttempts) {
        rescheduleJob(db, job.id, `retry after ${outcome.reason ?? "timeout"} (attempt ${job.attempts})`);
        appendJobEvent(db, job.id, "requeued", outcome.reason ?? "timeout", now());
        jobLogger.warn("job requeued after a timeout", { attempts: job.attempts, reason: outcome.reason });
        return true;
      }

      finishJob(
        db,
        {
          id: job.id,
          status: outcome.status,
          reason: outcome.reason,
          error: outcome.error,
          sessionId: outcome.sessionId ?? null,
          directory: outcome.directory ?? null,
          branch: outcome.branch ?? null,
        },
        now(),
      );
      appendJobEvent(db, job.id, outcome.status, outcome.reason ?? outcome.error, now());
      jobLogger.info("job finished", { status: outcome.status, reason: outcome.reason });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      finishJob(db, { id: job.id, status: "failed", error: message }, now());
      appendJobEvent(db, job.id, "failed", message, now());
      jobLogger.error("job failed", { error });
    }
    return true;
  };

  const pump = async (): Promise<void> => {
    while (!stopping) {
      if (paused) {
        await sleep(IDLE_DELAY_MS);
        continue;
      }
      let processed = false;
      try {
        processed = await runCycle();
      } catch (error) {
        logger.error("worker cycle failed", { error });
      }
      if (!processed) await sleep(IDLE_DELAY_MS);
    }
    running = false;
  };

  return {
    start() {
      if (running) return;
      stopping = false;
      running = true;
      const recovery = recoverStaleRunning(db, { now: now() });
      if (recovery.requeued > 0 || recovery.failed > 0) {
        logger.info("recovered stale jobs from a previous run", { ...recovery });
      }
      for (let index = 0; index < config.limits.concurrency; index += 1) {
        void pump();
      }
    },
    async stop() {
      stopping = true;
      abort.abort();
      while (running) await sleep(10);
    },
    async runOnce() {
      return await runCycle();
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    get paused() {
      return paused;
    },
  };
}
