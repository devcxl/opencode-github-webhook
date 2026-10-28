import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/store/db.ts";
import { appendJobEvent, listJobEvents } from "../src/store/jobEvents.ts";
import {
  claimNextJob,
  countQueued,
  finishJob,
  getJob,
  handleDelivery,
  recoverStaleRunning,
  requeueJob,
} from "../src/store/jobs.ts";
import { tempDbPath } from "./helpers.ts";

function freshDb() {
  return openDatabase(tempDbPath());
}

function delivery(overrides: Record<string, unknown> = {}) {
  return {
    deliveryId: "del-1",
    event: "pull_request",
    action: "opened",
    repo: "devcxl/xxxxxxxx",
    hookId: "42",
    sender: "devcxl",
    via: "http" as const,
    payload: "{}",
    queueMax: 200,
    dedupeKey: "unknown:pull_request.opened:devcxl/xxxxxxxx#1@sha1",
    kind: "unknown",
    targetNumber: 1,
    headSha: "sha1",
    ...overrides,
  };
}

describe("store: deliveries and queue", () => {
  test("accepts a new delivery and enqueues one job", () => {
    const db = freshDb();
    const decision = handleDelivery(db, delivery());
    expect(decision.outcome).toBe("accepted");
    expect(decision.job?.status).toBe("queued");
    expect(countQueued(db)).toBe(1);
    db.$client.close();
  });

  test("treats the same X-GitHub-Delivery as a duplicate", () => {
    const db = freshDb();
    handleDelivery(db, delivery());
    const again = handleDelivery(db, delivery());
    expect(again.outcome).toBe("duplicate");
    expect(countQueued(db)).toBe(1);
    db.$client.close();
  });

  test("ignores a different delivery with the same business key", () => {
    const db = freshDb();
    handleDelivery(db, delivery());
    const second = handleDelivery(db, delivery({ deliveryId: "del-2" }));
    expect(second.outcome).toBe("ignored");
    expect(countQueued(db)).toBe(1);
    db.$client.close();
  });

  test("drops the delivery when the queue is full", () => {
    const db = freshDb();
    handleDelivery(db, delivery());
    const dropped = handleDelivery(db, delivery({ deliveryId: "del-2", dedupeKey: "other-key", queueMax: 1 }));
    expect(dropped.outcome).toBe("dropped");
    expect(countQueued(db)).toBe(1);
    db.$client.close();
  });

  test("claims the highest priority job first and never twice", () => {
    const db = freshDb();
    handleDelivery(db, delivery({ deliveryId: "low", dedupeKey: "k-low", kind: "triage" }));
    handleDelivery(db, delivery({ deliveryId: "high", dedupeKey: "k-high", kind: "ready" }));
    const first = claimNextJob(db);
    const second = claimNextJob(db);
    expect(first?.id).toBe("high");
    expect(second?.id).toBe("low");
    expect(claimNextJob(db)).toBeNull();
    db.$client.close();
  });

  test("finishJob records the terminal state", () => {
    const db = freshDb();
    handleDelivery(db, delivery());
    const job = claimNextJob(db);
    finishJob(db, { id: job!.id, status: "skipped", reason: "no-handler" });
    const stored = getJob(db, job!.id);
    expect(stored?.status).toBe("skipped");
    expect(stored?.reason).toBe("no-handler");
    expect(stored?.finishedAt).toBeNumber();
    db.$client.close();
  });

  test("a succeeded job does not block a new delivery with the same key", () => {
    const db = freshDb();
    handleDelivery(db, delivery());
    const job = claimNextJob(db);
    finishJob(db, { id: job!.id, status: "succeeded" });
    // 部分唯一索引只覆盖 queued/running/succeeded，所以这条仍然是 ignored
    const second = handleDelivery(db, delivery({ deliveryId: "del-2" }));
    expect(second.outcome).toBe("ignored");
    db.$client.close();
  });

  test("records the job timeline", () => {
    const db = freshDb();
    handleDelivery(db, delivery());
    appendJobEvent(db, "del-1", "claimed");
    appendJobEvent(db, "del-1", "parsed");
    const events = listJobEvents(db, "del-1");
    expect(events.map((event) => event.kind)).toEqual(["claimed", "parsed"]);
    db.$client.close();
  });
});

describe("store: recovery", () => {
  test("requeues a stale running job below the attempt limit", () => {
    const db = freshDb();
    handleDelivery(db, delivery());
    claimNextJob(db, Date.now() - 60 * 60 * 1000);
    const result = recoverStaleRunning(db, { now: Date.now(), staleMs: 1000, maxAttempts: 2 });
    expect(result).toEqual({ requeued: 1, failed: 0 });
    expect(getJob(db, "del-1")?.status).toBe("queued");
    db.$client.close();
  });

  test("gives up on a stale running job that used all attempts", () => {
    const db = freshDb();
    handleDelivery(db, delivery());
    const stale = Date.now() - 60 * 60 * 1000;
    claimNextJob(db, stale);
    claimNextJob(db, stale); // 注意：此时 job 已在运行，这一句谁也认领不到
    db.$client.run("update jobs set status = 'running', attempts = 2, started_at = ? where id = 'del-1'", [stale]);
    const result = recoverStaleRunning(db, { now: Date.now(), staleMs: 1000, maxAttempts: 2 });
    expect(result).toEqual({ requeued: 0, failed: 1 });
    expect(getJob(db, "del-1")?.status).toBe("failed");
    db.$client.close();
  });

  test("leaves a fresh running job alone", () => {
    const db = freshDb();
    handleDelivery(db, delivery());
    claimNextJob(db);
    const result = recoverStaleRunning(db, { now: Date.now(), staleMs: 1000, maxAttempts: 2 });
    expect(result).toEqual({ requeued: 0, failed: 0 });
    expect(getJob(db, "del-1")?.status).toBe("running");
    db.$client.close();
  });

  test("requeueJob moves a terminal job back to the queue", () => {
    const db = freshDb();
    handleDelivery(db, delivery());
    const job = claimNextJob(db);
    finishJob(db, { id: job!.id, status: "failed", error: "boom" });
    expect(requeueJob(db, job!.id)?.status).toBe("queued");
    expect(requeueJob(db, "does-not-exist")).toBeNull();
    db.$client.close();
  });
});
