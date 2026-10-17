import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import type { JobHandler, JobOutcome } from "../core/jobs/types.ts";
import { appendJobEvent } from "../core/store/db.ts";
import { claimNextJob, finishJob, recoverStaleRunning, rescheduleJob, type Job } from "../core/store/jobs.ts";

/** job 泵的控制面：`runOnce` 供测试单步驱动；`pause` 只停止领取新 job，不打断正在执行的那个。 */
export interface WorkerLoop {
  start(): void;
  stop(): Promise<void>;
  /** 一次"领取/执行"循环；处理了 job 时返回 true。测试用。 */
  runOnce(): Promise<boolean>;
  pause(): void;
  resume(): void;
  readonly paused: boolean;
}

/** 没活可干时的空转间隔：队列没有唤醒机制，只能轮询。 */
const IDLE_DELAY_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 串行 job 泵。多个插件实例可能共用同一个数据库，所以每轮都通过单条原子 UPDATE 领取
 * （design §9.1）；竞争失败的实例只是发现没有 job 可领。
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

      // session *超时* 通常只是 provider 抖动，不是 job 本身有问题：在 limits.maxAttempts 内重试一次。
      // 预算停止正相反 —— 重试还会再超，只会多花钱（实测见过）—— 所以只有超时才重试（design §9.3）。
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
    /** 先回收上一个进程留下的僵尸 running job，再按 limits.concurrency 拉起泵。 */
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
    /** 停止泵，并触发 AbortSignal 让正在执行的 handler 中止；等泵循环退出后才返回。 */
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
