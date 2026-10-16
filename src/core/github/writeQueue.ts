import type { Logger } from "../log.ts";

export interface WriteQueue {
  /** Queue one write; the returned promise settles with that write's own result. */
  run<T>(label: string, action: () => Promise<T>): Promise<T>;
  readonly pending: number;
}

/**
 * GitHub asks integrators to make write requests serially with at least a one second pause
 * (docs/research §D4), and content-generating calls are capped per minute. Every mutating call in
 * this plugin goes through here so the pacing lives in exactly one place (design §5.4).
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
      // Keep the chain alive even when one write fails; the caller still sees its own rejection.
      chain = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
