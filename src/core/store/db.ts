import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Schema v1 — design §4.
 * deliveries / jobs / job_events are used from M0 on; budget / issue_state / sync_state are
 * declared here because the store is a single migration unit, and are filled from M2/M3 on.
 */
const MIGRATIONS: readonly string[] = [
  `
  create table if not exists deliveries (
    delivery_id text primary key,
    event       text,
    action      text,
    repo        text,
    hook_id     text,
    sender      text,
    received_at integer not null,
    outcome     text not null,
    reason      text
  );

  create table if not exists jobs (
    id            text primary key,
    delivery_id   text,
    kind          text not null,
    repo          text not null,
    target_number integer not null,
    head_sha      text,
    dedupe_key    text not null,
    priority      integer not null,
    status        text not null,
    attempts      integer not null default 0,
    reason        text,
    payload       text not null,
    session_id    text,
    worktree      text,
    branch        text,
    created_at    integer not null,
    started_at    integer,
    finished_at   integer,
    error         text
  );
  create unique index if not exists jobs_dedupe
    on jobs (dedupe_key, status) where status in ('queued', 'running', 'succeeded');
  create index if not exists jobs_status_priority on jobs (status, priority desc, created_at);

  create table if not exists job_events (
    job_id text not null,
    seq    integer not null,
    ts     integer not null,
    kind   text not null,
    detail text,
    primary key (job_id, seq)
  );

  create table if not exists budget (
    day    text not null,
    kind   text not null,
    runs   integer not null default 0,
    tokens integer not null default 0,
    usd    real not null default 0,
    primary key (day, kind)
  );

  create table if not exists issue_state (
    repo       text not null,
    number     integer not null,
    intent     text,
    confidence real,
    body_hash  text,
    triaged_at integer,
    primary key (repo, number)
  );

  create table if not exists sync_state (
    repo          text primary key,
    pr_cursor     text,
    issue_cursor  text,
    reconciled_at integer
  );
  `,
];

export function openDatabase(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("pragma journal_mode = wal");
  db.exec("pragma busy_timeout = 5000");
  applyMigrations(db);
  return db;
}

function applyMigrations(db: Database): void {
  for (const migration of MIGRATIONS) db.exec(migration);
}

export function appendJobEvent(db: Database, jobId: string, kind: string, detail?: string, now = Date.now()): void {
  const row = db.query("select coalesce(max(seq), 0) + 1 as next from job_events where job_id = ?").get(jobId) as {
    next: number;
  };
  db.run("insert into job_events (job_id, seq, ts, kind, detail) values (?, ?, ?, ?, ?)", [
    jobId,
    row.next,
    now,
    kind,
    detail ?? null,
  ]);
}

export function listJobEvents(db: Database, jobId: string): { ts: number; kind: string; detail: string | null }[] {
  return db
    .query("select ts, kind, detail from job_events where job_id = ? order by seq")
    .all(jobId) as { ts: number; kind: string; detail: string | null }[];
}
