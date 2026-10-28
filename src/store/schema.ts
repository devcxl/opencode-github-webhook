import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * 存储层的 schema 定义（drizzle 版）：与 `src/store/db.ts` 里的手写 DDL **逐列等价**。
 *
 * 这份文件是 schema 的唯一真相来源：`drizzle-kit generate` 由它产出迁移 SQL，
 * 查询层的类型也从它推导（`$inferSelect`）。手写 DDL 那条路保留到迁移完全落地为止，
 * 两条路并存的每一天都由 `test/store-schema.test.ts` 盯着它们是否一致。
 *
 * 注意：`drizzle-kit` 会用 esbuild 直接加载本文件，所以这里不能 import 项目里的其他模块
 * （跨文件 import 在它的加载器下不保证可用）。
 *
 * `enum` 只影响 TypeScript 侧的类型（列在 SQL 里仍是 `text`），所以行类型能直接表达
 * "状态只能是这几个值之一"，而不用另写一套联合类型。
 */

/** 一次 webhook 投递（design §4）。`via` 记录它从哪条入口进来：`http` 或 `forward`。 */
export const deliveries = sqliteTable("deliveries", {
  deliveryId: text("delivery_id").primaryKey(),
  event: text("event"),
  action: text("action"),
  repo: text("repo"),
  hookId: text("hook_id"),
  sender: text("sender"),
  receivedAt: integer("received_at").notNull(),
  outcome: text("outcome", { enum: ["accepted", "duplicate", "ignored", "dropped", "rejected"] }).notNull(),
  reason: text("reason"),
  via: text("via", { enum: ["http", "forward"] }),
});

/** 一个待办作业（design §4）。`payload` 是 webhook 原始 payload 的 JSON 文本。 */
export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    deliveryId: text("delivery_id"),
    kind: text("kind").notNull(),
    repo: text("repo").notNull(),
    targetNumber: integer("target_number").notNull(),
    headSha: text("head_sha"),
    dedupeKey: text("dedupe_key").notNull(),
    priority: integer("priority").notNull(),
    status: text("status", { enum: ["queued", "running", "succeeded", "failed", "skipped", "expired"] }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    reason: text("reason"),
    payload: text("payload").notNull(),
    sessionId: text("session_id"),
    directory: text("directory"),
    branch: text("branch"),
    createdAt: integer("created_at").notNull(),
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
    error: text("error"),
  },
  (t) => [
    // 局部唯一索引：挡住"同一个业务键 + 同一个状态"的第二个 job。
    // 它挡不住跨状态的重复（queued 与 running 可以并存），那一条由查询层的存活 job 检查负责。
    uniqueIndex("jobs_dedupe")
      .on(t.dedupeKey, t.status)
      .where(sql`status in ('queued', 'running', 'succeeded')`),
    // 取队列时按 `order by priority desc, created_at asc` 排（design §9.1）。
    // 排序方向必须逐列匹配：SQLite 只能整体反向扫描索引，升序写法会多一次临时排序。
    index("jobs_status_priority").on(t.status, sql`${t.priority} desc`, t.createdAt),
  ],
);

/** 某个 job 的阶段时间线（design §10）。同一 job 的事件按写入顺序定序，不依赖自增列。 */
export const jobEvents = sqliteTable(
  "job_events",
  {
    jobId: text("job_id").notNull(),
    seq: integer("seq").notNull(),
    ts: integer("ts").notNull(),
    kind: text("kind").notNull(),
    detail: text("detail"),
  },
  (t) => [primaryKey({ columns: [t.jobId, t.seq] })],
);

/** 日额记账：每跑完一次会话就往 (day, kind) 这一格累加（design §9.5）。 */
export const budget = sqliteTable(
  "budget",
  {
    day: text("day").notNull(),
    kind: text("kind").notNull(),
    runs: integer("runs").notNull().default(0),
    tokens: integer("tokens").notNull().default(0),
    usd: real("usd").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.kind] })],
);

/** issue 的 triage 结论：intent / confidence / body hash（design §4，W2 → W3 的桥）。 */
export const issueState = sqliteTable(
  "issue_state",
  {
    repo: text("repo").notNull(),
    number: integer("number").notNull(),
    intent: text("intent"),
    confidence: real("confidence"),
    bodyHash: text("body_hash"),
    triagedAt: integer("triaged_at"),
  },
  (t) => [primaryKey({ columns: [t.repo, t.number] })],
);
