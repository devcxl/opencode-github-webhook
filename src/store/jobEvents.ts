import { eq, sql } from "drizzle-orm";
import type { StoreHandle } from "./migrations.ts";
import { jobEvents } from "./schema.ts";

/**
 * job 的阶段时间线（design §10）：每个 job 跑过哪些阶段、什么时候、出了什么事。
 *
 * 事件按写入顺序定序（`seq` = 当前最大值 +1），不依赖数据库自增——所以同一条 job 的事件
 * 顺序在多实例下也是确定的。
 */

/** 给 job 追加一条阶段事件。 */
export function appendJobEvent(
  db: StoreHandle,
  jobId: string,
  kind: string,
  detail?: string,
  now = Date.now(),
): void {
  const row = db
    .select({ next: sql<number>`coalesce(max(${jobEvents.seq}), 0) + 1` })
    .from(jobEvents)
    .where(eq(jobEvents.jobId, jobId))
    .get();
  db.insert(jobEvents)
    .values({ jobId, seq: row?.next ?? 1, ts: now, kind, detail: detail ?? null })
    .run();
}

/** 按 seq 顺序读出某个 job 的全部事件。 */
export function listJobEvents(
  db: StoreHandle,
  jobId: string,
): { ts: number; kind: string; detail: string | null }[] {
  return db
    .select({ ts: jobEvents.ts, kind: jobEvents.kind, detail: jobEvents.detail })
    .from(jobEvents)
    .where(eq(jobEvents.jobId, jobId))
    .orderBy(jobEvents.seq)
    .all();
}
