import type { Database } from "bun:sqlite";

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "skipped" | "expired";
export type DeliveryOutcome = "accepted" | "duplicate" | "ignored" | "dropped" | "rejected";

/** Higher value wins when the queue is over its limit (design §9.5). */
export const KIND_PRIORITY: Readonly<Record<string, number>> = {
  /** `ready` covers the whole authorised-issue flow; reply vs implement is decided inside it. */
  ready: 30,
  review: 20,
  triage: 10,
  unknown: 0,
};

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

export function getJob(db: Database, id: string): Job | null {
  const row = db.query("select * from jobs where id = ?").get(id) as JobRow | null;
  return row ? toJob(row) : null;
}

export function listJobs(db: Database, options: { limit?: number; status?: JobStatus } = {}): Job[] {
  const limit = options.limit ?? 20;
  const rows = options.status
    ? (db.query("select * from jobs where status = ? order by created_at desc limit ?").all(options.status, limit) as JobRow[])
    : (db.query("select * from jobs order by created_at desc limit ?").all(limit) as JobRow[]);
  return rows.map(toJob);
}

/**
 * The newest job for every dedupe key, whatever its status. Reconcile uses this to decide what
 * "already handled" means, and it must include failures: otherwise a job that always fails would
 * be re-queued on every cycle.
 */
export function listJobKeysWithStatus(db: Database): { dedupeKey: string; status: JobStatus }[] {
  const rows = db
    .query(
      `select dedupe_key, status from jobs j
       where created_at = (select max(created_at) from jobs where dedupe_key = j.dedupe_key)`,
    )
    .all() as { dedupe_key: string; status: string }[];
  return rows.map((row) => ({ dedupeKey: row.dedupe_key, status: row.status as JobStatus }));
}

export function countQueued(db: Database): number {
  const row = db.query("select count(*) as n from jobs where status = 'queued'").get() as { n: number };
  return row.n;
}

export function countByStatus(db: Database): Record<string, number> {
  const rows = db.query("select status, count(*) as n from jobs group by status").all() as { status: string; n: number }[];
  return Object.fromEntries(rows.map((row) => [row.status, row.n]));
}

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
 * Insert one job. The partial unique index `jobs_dedupe` blocks a second live job with the same
 * business key, so a repeat delivery is not enqueued twice (design §9.2 layer 2).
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

function findLiveJobByKey(db: Database, dedupeKey: string): Job | null {
  const row = db
    .query("select * from jobs where dedupe_key = ? and status in ('queued', 'running', 'succeeded') order by created_at limit 1")
    .get(dedupeKey) as JobRow | null;
  return row ? toJob(row) : null;
}

export interface DeliveryInput {
  deliveryId: string;
  event: string;
  action: string | null;
  repo: string;
  hookId: string | null;
  sender: string | null;
  outcome: DeliveryOutcome;
  reason?: string;
}

export function recordDelivery(db: Database, input: DeliveryInput, now = Date.now()): boolean {
  const result = db.run(
    "insert or ignore into deliveries (delivery_id, event, action, repo, hook_id, sender, received_at, outcome, reason) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
    ],
  );
  return result.changes > 0;
}

function setDeliveryOutcome(db: Database, deliveryId: string, outcome: DeliveryOutcome, reason?: string): void {
  db.run("update deliveries set outcome = ?, reason = ? where delivery_id = ?", [outcome, reason ?? null, deliveryId]);
}

export interface DeliveryDecision {
  outcome: DeliveryOutcome;
  job?: Job;
  reason?: string;
}

/**
 * The receiver's only write path: delivery de-duplication and the queue decision happen in one
 * transaction, so a delivery is either fully recorded or not recorded at all (design §4).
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
 * Atomic claim: a single UPDATE ... RETURNING so that several plugin instances sharing the
 * database can never run the same job twice (design §4, §9.1).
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

export interface FinishInput {
  id: string;
  status: Extract<JobStatus, "succeeded" | "failed" | "skipped" | "expired">;
  reason?: string;
  error?: string;
  sessionId?: string | null;
  directory?: string | null;
  branch?: string | null;
}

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

export function updateJobSession(db: Database, id: string, patch: { sessionId?: string; directory?: string; branch?: string }): void {
  db.run(
    "update jobs set session_id = coalesce(?, session_id), directory = coalesce(?, directory), branch = coalesce(?, branch) where id = ?",
    [patch.sessionId ?? null, patch.directory ?? null, patch.branch ?? null, id],
  );
}

export interface RecoveryResult {
  requeued: number;
  failed: number;
}

/**
 * On load, a job left in `running` state by a previous process is either put back in the queue or
 * given up on. Only stale rows are touched, so a job that another instance is actively running
 * (design §9.1) keeps going.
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
 * Put a claimed job back in the queue without touching the attempt counter. Used for bounded
 * retries of jobs whose session simply timed out (design §9.3).
 */
export function rescheduleJob(db: Database, id: string, reason: string): Job | null {
  const changed = db.run(
    "update jobs set status = 'queued', started_at = null, finished_at = null, reason = ? where id = ? and status = 'running'",
    [reason, id],
  ).changes;
  return changed > 0 ? getJob(db, id) : null;
}

/**
 * Control-plane only: move a terminal job back to the queue. Attempts are kept so an operator
 * retry cannot turn into an unbounded loop.
 */
export function requeueJob(db: Database, id: string): Job | null {
  const changed = db.run(
    `update jobs set status = 'queued', started_at = null, finished_at = null, reason = 'requeued by operator'
     where id = ? and status in ('failed', 'skipped', 'expired')`,
    [id],
  ).changes;
  return changed > 0 ? getJob(db, id) : null;
}
