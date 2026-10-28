import type { Database } from "bun:sqlite";

/** job 的生命周期状态；终态是 succeeded / failed / skipped / expired。 */
export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "skipped" | "expired";
/**
 * 投递的处置结果：accepted 已入队；duplicate 重复投递；ignored 路由不接或业务键重复；
 * dropped 队列已满。`rejected` 只用作事务内的入库占位（见 `handleDelivery`）。
 */
export type DeliveryOutcome = "accepted" | "duplicate" | "ignored" | "dropped" | "rejected";

/** 队列超过上限时按这个数值丢优先级低的（design §9.5）。 */
export const KIND_PRIORITY: Readonly<Record<string, number>> = {
  /** `ready` 覆盖整条已授权 issue 流程；走 reply 还是 implement 在流程内部决定。 */
  ready: 30,
  review: 20,
  triage: 10,
  unknown: 0,
};

/** 一行 job 记录。`payload` 是 webhook 原始 payload 的 JSON 文本，`attempts` 是被领取的次数。 */
export interface Job {
  id: string;
  deliveryId: string | null;
  kind: string;
  repo: string;
  targetNumber: number;
  headSha: string | null;
  dedupeKey: string;
  priority: number;
  status: JobStatus;
  attempts: number;
  reason: string | null;
  payload: string;
  sessionId: string | null;
  directory: string | null;
  branch: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
}

interface JobRow {
  id: string;
  delivery_id: string | null;
  kind: string;
  repo: string;
  target_number: number;
  head_sha: string | null;
  dedupe_key: string;
  priority: number;
  status: string;
  attempts: number;
  reason: string | null;
  payload: string;
  session_id: string | null;
  directory: string | null;
  branch: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
}

function toJob(row: JobRow): Job {
  return {
    id: row.id,
    deliveryId: row.delivery_id,
    kind: row.kind,
    repo: row.repo,
    targetNumber: row.target_number,
    headSha: row.head_sha,
    dedupeKey: row.dedupe_key,
    priority: row.priority,
    status: row.status as JobStatus,
    attempts: row.attempts,
    reason: row.reason,
    payload: row.payload,
    sessionId: row.session_id,
    directory: row.directory,
    branch: row.branch,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    error: row.error,
  };
}

/** 按 id 取一个 job；不存在返回 null。 */
export function getJob(db: Database, id: string): Job | null {
  const row = db.query("select * from jobs where id = ?").get(id) as JobRow | null;
  return row ? toJob(row) : null;
}

/** 按创建时间倒序列出 job（默认 20 条），可按状态过滤。 */
export function listJobs(db: Database, options: { limit?: number; status?: JobStatus } = {}): Job[] {
  const limit = options.limit ?? 20;
  const rows = options.status
    ? (db.query("select * from jobs where status = ? order by created_at desc limit ?").all(options.status, limit) as JobRow[])
    : (db.query("select * from jobs order by created_at desc limit ?").all(limit) as JobRow[]);
  return rows.map(toJob);
}

/** 队列深度：`queued` 状态的 job 数（接收端背压的判据，design §9.5）。 */
export function countQueued(db: Database): number {
  const row = db.query("select count(*) as n from jobs where status = 'queued'").get() as { n: number };
  return row.n;
}

/** 按状态计数（控制面 status 用）。 */
export function countByStatus(db: Database): Record<string, number> {
  const rows = db.query("select status, count(*) as n from jobs group by status").all() as { status: string; n: number }[];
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
 * 插入一个 job。局部唯一索引 `jobs_dedupe` 挡住同一个业务键的第二个存活 job，所以重复投递
 * 不会被入队两次（design §9.2 第 2 层）。
 */
export function enqueueJob(
  db: Database,
  input: EnqueueInput,
  now = Date.now(),
): { job: Job; inserted: boolean } {
  const priority = input.priority ?? KIND_PRIORITY[input.kind] ?? 0;
  const existing = findLiveJobByKey(db, input.dedupeKey);
  if (existing) return { job: existing, inserted: false };

  db.run(
    `insert into jobs (id, delivery_id, kind, repo, target_number, head_sha, dedupe_key, priority, status, attempts, payload, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
    [
      input.id,
      input.deliveryId,
      input.kind,
      input.repo,
      input.targetNumber,
      input.headSha ?? null,
      input.dedupeKey,
      priority,
      input.payload,
      now,
    ],
  );
  const job = getJob(db, input.id);
  if (!job) throw new Error(`job ${input.id} disappeared right after insert`);
  return { job, inserted: true };
}

/**
 * 同一个业务键是否已有存活 job（queued/running/succeeded）。口径与 `jobs_dedupe` 唯一索引一致：
 * failed/skipped/expired 不算存活，可以重新入队。
 */
function findLiveJobByKey(db: Database, dedupeKey: string): Job | null {
  const row = db
    .query("select * from jobs where dedupe_key = ? and status in ('queued', 'running', 'succeeded') order by created_at limit 1")
    .get(dedupeKey) as JobRow | null;
  return row ? toJob(row) : null;
}

/** 这条投递从哪条入口进来。两条入口共用同一个处理函数，靠它区分。 */
export type DeliveryVia = "http" | "forward";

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
 */
export function recordDelivery(db: Database, input: DeliveryInput, now = Date.now()): boolean {
  const result = db.run(
    "insert or ignore into deliveries (delivery_id, event, action, repo, hook_id, sender, received_at, outcome, reason, via) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      input.deliveryId,
      input.event,
      input.action,
      input.repo,
      input.hookId,
      input.sender,
      now,
      input.outcome,
      input.reason ?? null,
      input.via,
    ],
  );
  return result.changes > 0;
}

/** 某条投递从哪条入口进来；没记录过返回 null。 */
export function deliveryVia(db: Database, deliveryId: string): DeliveryVia | null {
  const row = db.query("select via from deliveries where delivery_id = ?").get(deliveryId) as {
    via: string | null;
  } | null;
  return (row?.via as DeliveryVia | undefined) ?? null;
}

/** 按入口统计投递数与最近一条的时间：两条入口"各自还用不用"的直接答案。 */
export function countDeliveriesByVia(db: Database): { via: DeliveryVia; deliveries: number; lastAt: number }[] {
  return db
    .query(
      "select via, count(*) as deliveries, max(received_at) as lastAt from deliveries where via is not null group by via",
    )
    .all() as { via: DeliveryVia; deliveries: number; lastAt: number }[];
}

/**
 * 投递先以 `rejected`/`in-flight` 占位入库（这样重复投递会撞主键），事务结束时再改写成
 * 最终结果。
 */
function setDeliveryOutcome(db: Database, deliveryId: string, outcome: DeliveryOutcome, reason?: string): void {
  db.run("update deliveries set outcome = ?, reason = ? where delivery_id = ?", [outcome, reason ?? null, deliveryId]);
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
  db: Database,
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
  const tx = db.transaction((): DeliveryDecision => {
    const isNew = recordDelivery(db, { ...input, outcome: "rejected", reason: "in-flight" }, now);
    if (!isNew) return { outcome: "duplicate" };

    if (countQueued(db) >= input.queueMax) {
      setDeliveryOutcome(db, input.deliveryId, "dropped", "queue-full");
      return { outcome: "dropped", reason: "queue-full" };
    }

    const { job, inserted } = enqueueJob(
      db,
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
      setDeliveryOutcome(db, input.deliveryId, "ignored", `duplicate business key ${input.dedupeKey}`);
      return { outcome: "ignored", job, reason: "duplicate-business-key" };
    }

    setDeliveryOutcome(db, input.deliveryId, "accepted");
    return { outcome: "accepted", job };
  });

  return tx();
}

/**
 * 原子领取：单条 `UPDATE ... RETURNING`，所以共用一个数据库的多个插件实例绝不会跑同一个
 * job（design §4、§9.1）。
 */
export function claimNextJob(db: Database, now = Date.now()): Job | null {
  const row = db
    .query(
      `update jobs set status = 'running', started_at = ?, attempts = attempts + 1
       where id = (
         select id from jobs where status = 'queued'
         order by priority desc, created_at asc limit 1
       )
       returning *`,
    )
    .get(now) as JobRow | null;
  return row ? toJob(row) : null;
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
 * 落终态。除 status 与 finished_at 外的字段都用 `coalesce`：调用方没传就保留原值，
 * 于是收尾代码可以只补自己知道的那几项。
 */
export function finishJob(db: Database, input: FinishInput, now = Date.now()): void {
  db.run(
    `update jobs set status = ?, finished_at = ?, reason = coalesce(?, reason), error = coalesce(?, error),
       session_id = coalesce(?, session_id), directory = coalesce(?, directory), branch = coalesce(?, branch)
     where id = ?`,
    [
      input.status,
      now,
      input.reason ?? null,
      input.error ?? null,
      input.sessionId ?? null,
      input.directory ?? null,
      input.branch ?? null,
      input.id,
    ],
  );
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
  db: Database,
  options: { staleMs?: number; maxAttempts?: number; now?: number } = {},
): RecoveryResult {
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? 45 * 60 * 1000;
  const maxAttempts = options.maxAttempts ?? 2;
  const cutoff = now - staleMs;

  const requeued = db.run(
    `update jobs set status = 'queued', started_at = null, reason = 'recovered after restart'
     where status = 'running' and coalesce(started_at, created_at) <= ? and attempts < ?`,
    [cutoff, maxAttempts],
  ).changes;

  const failed = db.run(
    `update jobs set status = 'failed', finished_at = ?, error = 'stale running job exceeded attempts'
     where status = 'running' and coalesce(started_at, created_at) <= ? and attempts >= ?`,
    [now, cutoff, maxAttempts],
  ).changes;

  return { requeued, failed };
}

/**
 * 把已领取的 job 放回队列，但不动尝试次数计数器。用于会话单纯超时这类作业的有界重试
 * （design §9.3）。
 */
export function rescheduleJob(db: Database, id: string, reason: string): Job | null {
  const changed = db.run(
    "update jobs set status = 'queued', started_at = null, finished_at = null, reason = ? where id = ? and status = 'running'",
    [reason, id],
  ).changes;
  return changed > 0 ? getJob(db, id) : null;
}

/**
 * 只给控制面用：把终态 job 放回队列。尝试次数保留，所以操作员重试不会变成无界循环。
 */
export function requeueJob(db: Database, id: string): Job | null {
  const changed = db.run(
    `update jobs set status = 'queued', started_at = null, finished_at = null, reason = 'requeued by operator'
     where id = ? and status in ('failed', 'skipped', 'expired')`,
    [id],
  ).changes;
  return changed > 0 ? getJob(db, id) : null;
}
