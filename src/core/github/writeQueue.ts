import type { Logger } from "../log.ts";

/** 串行写队列：所有变更类调用都从这里过，同一宿主内写操作按序且满足最小间隔（design §5.4）。 */
export interface WriteQueue {
  /** 排队一次写；返回的 promise 兑现该次写自身的结果。 */
  run<T>(label: string, action: () => Promise<T>): Promise<T>;
  readonly pending: number;
}

/**
 * GitHub 要求集成方串行写、且两次之间至少隔一秒（docs/research §D4），生成内容的调用还有每分钟上限。
 * 本插件所有变更类调用都从这里过，节流逻辑因此只有一处（design §5.4）。
 */
export function createWriteQueue(options: {
  minIntervalMs: number;
  logger: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): WriteQueue {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let chain: Promise<unknown> = Promise.resolve();
  let lastStart: number | null = null;
  let pending = 0;

  return {
    get pending() {
      return pending;
    },
    run<T>(label: string, action: () => Promise<T>): Promise<T> {
      pending += 1;
      const result = chain.then(async () => {
        if (lastStart !== null) {
          const waitFor = lastStart + options.minIntervalMs - now();
          if (waitFor > 0) await sleep(waitFor);
        }
        lastStart = now();
        try {
          return await action();
        } finally {
          pending -= 1;
        }
      });
      // 一次写失败也要保住链条；调用方仍能收到自己那份 rejection。
      chain = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
