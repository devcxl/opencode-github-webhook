import { and, count, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { StoreHandle } from "./migrations.ts";
import { deliveries, jobs } from "./schema.ts";

/**
 * 队列与投递的读写（design §4、§9）。
 *
 * 全部走 drizzle 的查询构造器：列名与行类型由 `src/store/schema.ts` 推导，写错列名在
 * 编译期就被拦下。涉及"受影响行数"的地方用 `.returning()` 表达——0.45.x 的 bun-sqlite
 * 驱动把 `.run()` 的返回类型写成 `void`（见 ADR 0006），所以拿不到 `changes`。
 */

/** job 的生命周期状态；终态是 succeeded / failed / skipped / expired。 */
export type JobStatus = typeof jobs.$inferSelect["status"];

/**
 * 投递的处置结果：accepted 已入队；duplicate 重复投递；ignored 路由不接或业务键重复；
 * dropped 队列已满。`rejected` 只用作事务内的入库占位（见 `handleDelivery`）。
 */
export type DeliveryOutcome = typeof deliveries.$inferSelect["outcome"];

/** 这条投递从哪条入口进来。两条入口共用同一个处理函数，靠它区分。 */
export type DeliveryVia = NonNullable<typeof deliveries.$inferSelect["via"]>;

/** 队列超过上限时按这个数值丢优先级低的（design §9.5）。 */
export const KIND_PRIORITY: Readonly<Record<string, number>> = {
  /** `ready` 覆盖整条已授权 issue 流程；走 reply 还是 implement 在流程内部决定。 */
  ready: 30,
  review: 20,
  triage: 10,
  unknown: 0,
};

/** 某个 kind 的优先级；不认识的 kind 记 0。路由与入队共用这一处默认值。 */
export function priorityForKind(kind: string): number {
  return KIND_PRIORITY[kind] ?? 0;
}

/** 一行 job 记录。`payload` 是 webhook 原始 payload 的 JSON 文本，`attempts` 是被领取的次数。 */
export type Job = typeof jobs.$inferSelect;

/** 按 id 取一个 job；不存在返回 null。 */
export function getJob(db: StoreHandle, id: string): Job | null {
  return db.select().from(jobs).where(eq(jobs.id, id)).get() ?? null;
}

/** 按创建时间倒序列出 job（默认 20 条），可按状态过滤。 */
export function listJobs(db: StoreHandle, options: { limit?: number; status?: JobStatus } = {}): Job[] {
  const limit = options.limit ?? 20;
  const base = db.select().from(jobs);
  const filtered = options.status ? base.where(eq(jobs.status, options.status)) : base;
  return filtered.orderBy(desc(jobs.createdAt)).limit(limit).all();
}

/** 队列深度：`queued` 状态的 job 数（接收端背压的判据，design §9.5）。 */
export function countQueued(db: StoreHandle): number {
  return db.select({ n: count() }).from(jobs).where(eq(jobs.status, "queued")).get()?.n ?? 0;
}

/** 按状态计数（控制面 status 用）。 */
export function countByStatus(db: StoreHandle): Record<string, number> {
  const rows = db.select({ status: jobs.status, n: count() }).from(jobs).groupBy(jobs.status).all();
  return Object.fromEntries(rows.map((row) => [row.status, row.n]));
}

/** 入队输入；`priority` 缺省时按 kind 查 `KIND_PRIORITY`（不认识的 kind 记 0）。 */
export interface EnqueueInput {
  id: string;
  deliveryId: string | null;
  kind: string;
  repo: string;
  targetNumber: number;
  headSha?: string | null;
  dedupeKey: string;
  payload: string;
  priority?: number;
}

/**
 * 插入一个 job。局部唯一索引 `jobs_dedupe` 挡住同一个业务键的**同状态**第二个 job，
 * 而跨状态的重复（queued 与 running 并存）由下面的存活 job 检查负责（design §9.2 第 2 层）。
 */
export function enqueueJob(
  db: StoreHandle,
  input: EnqueueInput,
  now = Date.now(),
): { job: Job; inserted: boolean } {
  const priority = input.priority ?? priorityForKind(input.kind);
  const existing = findLiveJobByKey(db, input.dedupeKey);
  if (existing) return { job: existing, inserted: false };

  db.insert(jobs)
    .values({
      id: input.id,
      deliveryId: input.deliveryId,
      kind: input.kind,
      repo: input.repo,
      targetNumber: input.targetNumber,
      headSha: input.headSha ?? null,
      dedupeKey: input.dedupeKey,
      priority,
      status: "queued",
      attempts: 0,
      payload: input.payload,
      createdAt: now,
    })
    .run();
  const job = getJob(db, input.id);
  if (!job) throw new Error(`job ${input.id} disappeared right after insert`);
  return { job, inserted: true };
}

/**
 * 同一个业务键是否已有存活 job（queued/running/succeeded）。口径与 `jobs_dedupe` 唯一索引一致：
 * failed/skipped/expired 不算存活，可以重新入队。
 */
function findLiveJobByKey(db: StoreHandle, dedupeKey: string): Job | null {
  return (
    db
      .select()
      .from(jobs)
      .where(and(eq(jobs.dedupeKey, dedupeKey), inArray(jobs.status, ["queued", "running", "succeeded"])))
      .orderBy(jobs.createdAt)
      .limit(1)
      .get() ?? null
  );
}

/** 一次投递的入库字段；`outcome` 的最终值由处理路径决定。 */
export interface DeliveryInput {
  deliveryId: string;
  event: string;
  action: string | null;
  repo: string;
  hookId: string | null;
  sender: string | null;
  via: DeliveryVia;
  outcome: DeliveryOutcome;
  reason?: string;
}

/**
 * 记录一次投递。`delivery_id` 是主键，重投同一 id 时插入被忽略并返回 false——调用方据此
 * 判成 duplicate。
 *
 * 这里用 `on conflict do nothing` 而不是 `insert or ignore`：前者只挡唯一键冲突，后者会连
 * NOT NULL 违规一起静默吞掉（那等于悄悄丢数据）。代价是脏数据现在会报错而不是消失。
 */
export function recordDelivery(db: StoreHandle, input: DeliveryInput, now = Date.now()): boolean {
  const inserted = db
    .insert(deliveries)
    .values({
      deliveryId: input.deliveryId,
      event: input.event,
      action: input.action,
      repo: input.repo,
      hookId: input.hookId,
      sender: input.sender,
      via: input.via,
      outcome: input.outcome,
      reason: input.reason ?? null,
      receivedAt: now,
    })
    .onConflictDoNothing()
    .returning({ deliveryId: deliveries.deliveryId })
    .all();
  return inserted.length > 0;
}

/** 某条投递从哪条入口进来；没记录过返回 null。 */
export function deliveryVia(db: StoreHandle, deliveryId: string): DeliveryVia | null {
  return db.select({ via: deliveries.via }).from(deliveries).where(eq(deliveries.deliveryId, deliveryId)).get()?.via ?? null;
}

/** 按入口统计投递数与最近一条的时间：两条入口"各自还用不用"的直接答案。 */
export function countDeliveriesByVia(db: StoreHandle): { via: DeliveryVia; deliveries: number; lastAt: number }[] {
  const rows = db
    .select({
      via: deliveries.via,
      deliveries: count(),
      lastAt: sql<number>`max(${deliveries.receivedAt})`,
    })
    .from(deliveries)
    .where(isNotNull(deliveries.via))
    .groupBy(deliveries.via)
    .all();
  return rows.map((row) => ({ via: row.via as DeliveryVia, deliveries: row.deliveries, lastAt: row.lastAt }));
}

/** 改写一条投递的最终结果。 */
function setDeliveryOutcome(
  db: StoreHandle,
  deliveryId: string,
  outcome: DeliveryOutcome,
  reason?: string,
): void {
  db.update(deliveries).set({ outcome, reason: reason ?? null }).where(eq(deliveries.deliveryId, deliveryId)).run();
}

/** `handleDelivery` 的判定结果：入队成功时带上 job，其余情况只带 outcome/reason。 */
export interface DeliveryDecision {
  outcome: DeliveryOutcome;
  job?: Job;
  reason?: string;
}

/**
 * 接收端唯一的写路径：投递去重和队列决策在同一个事务里完成，所以一次投递要么完整落库、
 * 要么完全没落（design §4）。
 */
export function handleDelivery(
  db: StoreHandle,
  input: Omit<DeliveryInput, "outcome"> & {
    payload: string;
    queueMax: number;
    dedupeKey: string;
    kind?: string;
    targetNumber?: number;
    headSha?: string | null;
    priority?: number;
  },
  now = Date.now(),
): DeliveryDecision {
  return db.transaction((tx) => {
    const isNew = tx
      .insert(deliveries)
      .values({
        deliveryId: input.deliveryId,
        event: input.event,
        action: input.action,
        repo: input.repo,
        hookId: input.hookId,
        sender: input.sender,
        via: input.via,
        outcome: "rejected",
        reason: "in-flight",
        receivedAt: now,
      })
      .onConflictDoNothing()
      .returning({ deliveryId: deliveries.deliveryId })
      .all();
    if (isNew.length === 0) return { outcome: "duplicate" };

    if (countQueued(tx) >= input.queueMax) {
      setDeliveryOutcome(tx, input.deliveryId, "dropped", "queue-full");
      return { outcome: "dropped", reason: "queue-full" };
    }

    const { job, inserted } = enqueueJob(
      tx,
      {
        id: input.deliveryId,
        deliveryId: input.deliveryId,
        kind: input.kind ?? "unknown",
        repo: input.repo,
        targetNumber: input.targetNumber ?? 0,
        headSha: input.headSha ?? null,
        dedupeKey: input.dedupeKey,
        payload: input.payload,
        priority: input.priority,
      },
      now,
    );

    if (!inserted) {
      setDeliveryOutcome(tx, input.deliveryId, "ignored", `duplicate business key ${input.dedupeKey}`);
      return { outcome: "ignored", job, reason: "duplicate-business-key" };
    }

    setDeliveryOutcome(tx, input.deliveryId, "accepted");
    return { outcome: "accepted", job };
  });
}

/**
 * 原子领取：单条 `UPDATE ... RETURNING`，所以共用一个数据库的多个插件实例绝不会跑同一个
 * job（design §4、§9.1）。
 */
export function claimNextJob(db: StoreHandle, now = Date.now()): Job | null {
  const next = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(eq(jobs.status, "queued"))
    .orderBy(desc(jobs.priority), jobs.createdAt)
    .limit(1);
  return (
    db
      .update(jobs)
      .set({ status: "running", startedAt: now, attempts: sql`${jobs.attempts} + 1` })
      .where(inArray(jobs.id, next))
      .returning()
      .get() ?? null
  );
}

/** 落终态时可补的字段；没提供的字段保持原值。 */
export interface FinishInput {
  id: string;
  status: Extract<JobStatus, "succeeded" | "failed" | "skipped" | "expired">;
  reason?: string;
  error?: string;
  sessionId?: string | null;
  directory?: string | null;
  branch?: string | null;
}

/**
 * 落终态。除 status 与 finished_at 外的字段都用"没传就保持原值"的写法：调用方没传就保留原值，
 * 于是收尾代码可以只补自己知道的那几项。
 */
export function finishJob(db: StoreHandle, input: FinishInput, now = Date.now()): void {
  db.update(jobs)
    .set({
      status: input.status,
      finishedAt: now,
      reason: input.reason ?? sql`${jobs.reason}`,
      error: input.error ?? sql`${jobs.error}`,
      sessionId: input.sessionId ?? sql`${jobs.sessionId}`,
      directory: input.directory ?? sql`${jobs.directory}`,
      branch: input.branch ?? sql`${jobs.branch}`,
    })
    .where(eq(jobs.id, input.id))
    .run();
}

/** 恢复扫描的结果：各有多少 job 被放回队列 / 判死。 */
export interface RecoveryResult {
  requeued: number;
  failed: number;
}

/**
 * 加载时处理上一个进程遗留的 `running` job：放回队列，或者放弃。只动已过期的行，所以另一个
 * 实例正在跑的 job（design §9.1）不受影响。默认 45 分钟算过期、最多尝试 2 次。
 */
export function recoverStaleRunning(
  db: StoreHandle,
  options: { staleMs?: number; maxAttempts?: number; now?: number } = {},
): RecoveryResult {
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? 45 * 60 * 1000;
  const maxAttempts = options.maxAttempts ?? 2;
  const cutoff = now - staleMs;

  const stale = () =>
    and(
      eq(jobs.status, "running"),
      sql`coalesce(${jobs.startedAt}, ${jobs.createdAt}) <= ${cutoff}`,
    );

  const requeued = db
    .update(jobs)
    .set({ status: "queued", startedAt: null, reason: "recovered after restart" })
    .where(and(stale(), sql`${jobs.attempts} < ${maxAttempts}`))
    .returning({ id: jobs.id })
    .all().length;

  const failed = db
    .update(jobs)
    .set({ status: "failed", finishedAt: now, error: "stale running job exceeded attempts" })
    .where(and(stale(), sql`${jobs.attempts} >= ${maxAttempts}`))
    .returning({ id: jobs.id })
    .all().length;

  return { requeued, failed };
}

/**
 * 把已领取的 job 放回队列，但不动尝试次数计数器。用于会话单纯超时这类作业的有界重试
 * （design §9.3）。
 */
export function rescheduleJob(db: StoreHandle, id: string, reason: string): Job | null {
  const changed = db
    .update(jobs)
    .set({ status: "queued", startedAt: null, finishedAt: null, reason })
    .where(and(eq(jobs.id, id), eq(jobs.status, "running")))
    .returning({ id: jobs.id })
    .all();
  return changed.length > 0 ? getJob(db, id) : null;
}

/**
 * 只给控制面用：把终态 job 放回队列。尝试次数保留，所以操作员重试不会变成无界循环。
 */
export function requeueJob(db: StoreHandle, id: string): Job | null {
  const changed = db
    .update(jobs)
    .set({ status: "queued", startedAt: null, finishedAt: null, reason: "requeued by operator" })
    .where(and(eq(jobs.id, id), inArray(jobs.status, ["failed", "skipped", "expired"])))
    .returning({ id: jobs.id })
    .all();
  return changed.length > 0 ? getJob(db, id) : null;
}
