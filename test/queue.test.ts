import { describe, expect, test } from "bun:test";
import { createLogger } from "../src/log.ts";
import { createJobQueue, type WebhookJob } from "../src/queue.ts";

const logger = createLogger({ level: "error", write: () => {} });

const input = (id: string) => ({
  deliveryId: id,
  event: "workflow_run",
  action: "completed",
  repo: "a/b",
  sender: "alice",
  payload: {},
});

describe("memory job queue", () => {
  test("processes events serially in order", async () => {
    const order: number[] = [];
    let active = 0;
    let maxActive = 0;
    const queue = createJobQueue({
      maxSize: 10,
      logger,
      handle: async (job) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, job.id === 1 ? 20 : 1));
        order.push(job.id);
        active -= 1;
      },
    });
    expect(queue.enqueue(input("d-1")).accepted).toBe(true);
    expect(queue.enqueue(input("d-2")).accepted).toBe(true);
    expect(queue.enqueue(input("d-3")).accepted).toBe(true);
    await queue.waitForIdle();
    expect(order).toEqual([1, 2, 3]);
    expect(maxActive).toBe(1);
    expect(queue.size).toBe(0);
  });

  test("drops events above maxSize", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const queue = createJobQueue({ maxSize: 1, logger, handle: async () => await gate });
    expect(queue.enqueue(input("d-1")).accepted).toBe(true);
    const second = queue.enqueue(input("d-2"));
    expect(second).toEqual({ accepted: false, reason: "queue-full" });
    release();
    await queue.waitForIdle();
  });

  test("a handler failure does not block later events", async () => {
    const seen: number[] = [];
    const queue = createJobQueue({
      maxSize: 10,
      logger,
      handle: async (job: WebhookJob) => {
        seen.push(job.id);
        if (job.id === 1) throw new Error("boom");
      },
    });
    queue.enqueue(input("d-1"));
    queue.enqueue(input("d-2"));
    await queue.waitForIdle();
    expect(seen).toEqual([1, 2]);
  });

  test("stop waits for in-flight work and rejects new events", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let done = false;
    const queue = createJobQueue({
      maxSize: 10,
      logger,
      handle: async () => {
        await gate;
        done = true;
      },
    });
    queue.enqueue(input("d-1"));
    const stopping = queue.stop();
    expect(queue.enqueue(input("d-2")).accepted).toBe(false);
    release();
    await stopping;
    expect(done).toBe(true);
  });
});
