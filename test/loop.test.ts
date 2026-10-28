import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/config.ts";
import type { JobHandler } from "../src/jobs/types.ts";
import { createLogger } from "../src/log.ts";
import { openDatabase } from "../src/store/db.ts";
import { listJobEvents } from "../src/store/jobEvents.ts";
import { handleDelivery } from "../src/store/jobs.ts";
import { createWorkerLoop } from "../src/host/loop.ts";
import { tempDbPath } from "./helpers.ts";

const logger = createLogger({ level: "error", write: () => {} });

function setupHandler(outcome: () => { status: "expired" | "failed" | "succeeded"; reason?: string }) {
  const config = validateConfig({ limits: { maxAttempts: 2 } });
  const db = openDatabase(tempDbPath());
  handleDelivery(db, {
    deliveryId: "job-1",
    event: "pull_request",
    action: "opened",
    repo: "devcxl/xxxxxxxx",
    hookId: null,
    sender: "devcxl",
    via: "http" as const,
    payload: "{}",
    queueMax: 10,
    kind: "review",
    dedupeKey: "review:devcxl/xxxxxxxx#1@sha",
    targetNumber: 1,
    headSha: "sha",
  });
  const handler: JobHandler = async () => outcome();
  const loop = createWorkerLoop({ config, db, logger, handlers: { review: handler } });
  return { db, loop };
}

describe("worker loop: bounded retries", () => {
  test("requeues a timed-out job while attempts remain, then gives up", async () => {
    const { db, loop } = setupHandler(() => ({ status: "expired", reason: "session-timeout" }));

    await loop.runOnce();
    const afterFirst = db.$client.query("select status, attempts, reason from jobs where id = 'job-1'").get() as {
      status: string;
      attempts: number;
      reason: string;
    };
    expect(afterFirst.status).toBe("queued");
    expect(afterFirst.attempts).toBe(1);
    expect(afterFirst.reason).toContain("retry after session-timeout");

    await loop.runOnce();
    const afterSecond = db.$client.query("select status, attempts from jobs where id = 'job-1'").get() as {
      status: string;
      attempts: number;
    };
    expect(afterSecond).toMatchObject({ status: "expired", attempts: 2 });
    expect(listJobEvents(db, "job-1").map((event) => event.kind)).toContain("requeued");
    db.$client.close();
  });

  test("does not retry a budget stop (it would breach again)", async () => {
    const { db, loop } = setupHandler(() => ({ status: "expired", reason: "budget" }));
    await loop.runOnce();
    const job = db.$client.query("select status, attempts, reason from jobs where id = 'job-1'").get() as {
      status: string;
      attempts: number;
      reason: string;
    };
    expect(job).toMatchObject({ status: "expired", attempts: 1, reason: "budget" });
    db.$client.close();
  });

  test("does not retry a moved job that already used its attempts", async () => {
    const { db, loop } = setupHandler(() => ({ status: "expired", reason: "session-timeout" }));
    await loop.runOnce();
    await loop.runOnce();
    const job = db.$client.query("select status, attempts from jobs where id = 'job-1'").get() as {
      status: string;
      attempts: number;
    };
    expect(job).toMatchObject({ status: "expired", attempts: 2 });
    db.$client.close();
  });

  test("does not retry a failed job", async () => {
    const { db, loop } = setupHandler(() => ({ status: "failed", reason: "invalid-output" }));
    await loop.runOnce();
    const job = db.$client.query("select status, attempts from jobs where id = 'job-1'").get() as {
      status: string;
      attempts: number;
    };
    expect(job).toMatchObject({ status: "failed", attempts: 1 });
    db.$client.close();
  });

  test("a successful job is finished as usual", async () => {
    const { db, loop } = setupHandler(() => ({ status: "succeeded" }));
    await loop.runOnce();
    expect(db.$client.query("select status from jobs where id = 'job-1'").get()).toMatchObject({ status: "succeeded" });
    db.$client.close();
  });
});
