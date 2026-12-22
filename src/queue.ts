import type { Logger } from "./log.ts";

/** 一条通过校验、等待送进 session 的 webhook 事件。 */
export interface WebhookJob {
  id: number;
  deliveryId: string;
  event: string;
  action: string | null;
  repo: string;
  sender: string | null;
  payload: unknown;
  enqueuedAt: number;
}

export type EnqueueInput = Omit<WebhookJob, "id" | "enqueuedAt">;

export interface EnqueueResult {
  accepted: boolean;
  job?: WebhookJob;
  reason?: string;
}

export interface JobQueue {
  enqueue(input: EnqueueInput): EnqueueResult;
  stop(): Promise<void>;
  /** 测试用：等当前已入队的事件全部处理完。 */
  waitForIdle(): Promise<void>;
  readonly size: number;
}

/**
 * 内存串行队列：不落库、不重试，进程重启即丢。处理函数抛错只记日志，不阻塞后续事件。
 * 用 promise 链保证同一时刻只处理一个事件，天然保序。
 */
export function createJobQueue(options: {
  maxSize: number;
  logger: Logger;
  handle: (job: WebhookJob) => Promise<void>;
}): JobQueue {
  const { maxSize, logger, handle } = options;
  let nextId = 1;
  let pending = 0;
  let stopped = false;
  let chain: Promise<void> = Promise.resolve();

  return {
    enqueue(input) {
      if (stopped) return { accepted: false, reason: "stopped" };
      if (pending >= maxSize) return { accepted: false, reason: "queue-full" };
      pending += 1;
      const job: WebhookJob = { ...input, id: nextId++, enqueuedAt: Date.now() };
      chain = chain.then(async () => {
        try {
          await handle(job);
        } catch (error) {
          logger.error("队列：处理事件失败", { jobId: job.id, event: job.event, repo: job.repo, error });
        } finally {
          pending -= 1;
        }
      });
      return { accepted: true, job };
    },
    async stop() {
      stopped = true;
      await chain;
    },
    async waitForIdle() {
      while (pending > 0) await chain;
    },
    get size() {
      return pending;
    },
  };
}
