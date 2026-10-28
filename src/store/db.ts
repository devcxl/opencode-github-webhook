import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * store 的入口：打开/创建 SQLite 库并保证 schema 到位（design §4）。
 *
 * Schema v1 —— design §4：deliveries / jobs / job_events 从 M0 起就在用；budget / issue_state
 * 也在这里声明，因为 store 是一个整体迁移单元，它们从 M2/M3 起才写入。
 *
 * 这份手写 DDL 与 `src/store/schema.ts`（drizzle 版）必须产出**同一张表**——
 * `test/store-schema.test.ts` 逐列比对两者。drizzle 的 `.primaryKey()` 必定带 NOT NULL，
 * 所以这里的主键列也写明 not null：SQLite 的 `TEXT PRIMARY KEY` 并不隐含 NOT NULL，
 * 不写明的话 NULL 主键会被放行（而 NULL 在唯一索引里互不相等，能插进多行）。
 * 这是一次收紧：主键为 NULL 本来就只能是 bug。
 */
const MIGRATIONS: readonly string[] = [
  `
  create table if not exists deliveries (
    delivery_id text primary key not null,
    event       text,
    action      text,
    repo        text,
    hook_id     text,
    sender      text,
    received_at integer not null,
    outcome     text not null,
    reason      text,
    via         text
  );

  create table if not exists jobs (
    id            text primary key not null,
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
    directory     text,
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

  `,
];

/**
 * 打开（必要时创建）数据库：先建出父目录，开 WAL 与 5s busy_timeout（多实例共享同一个库），
 * 再跑迁移。
 */
export function openDatabase(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("pragma journal_mode = wal");
  db.exec("pragma busy_timeout = 5000");
  applyMigrations(db);
  return db;
}

/** 按序执行建表语句，随后做那些需要判断当前 schema 的列迁移。 */
function applyMigrations(db: Database): void {
  for (const migration of MIGRATIONS) db.exec(migration);
  migrateJobWorktreeColumn(db);
  migrateDeliveryViaColumn(db);
}

/**
 * Schema v3 —— `deliveries.via` 记录这条投递从哪条入口进来（`http` 监听器 / `forward` 转发通道）。
 *
 * 存在的理由是把"两条入口各自还用不用"变成可查的数据，而不是凭感觉决定是否删掉其中一条。
 * `add column` 不幂等，所以先查列。
 */
function migrateDeliveryViaColumn(db: Database): void {
  const columns = db.query("pragma table_info(deliveries)").all() as { name: string }[];
  if (columns.some((column) => column.name === "via")) return;
  db.exec("alter table deliveries add column via text");
}

/**
 * Schema v2 —— 存"这个 job 跑在哪个目录"的列叫 `directory`，不叫 `worktree`：triage 和 reply
 * 会话跑在 scratch 目录里，那本来就不是 git worktree（design §4）。
 *
 * 改名不是幂等操作，所以不能放进上面的语句列表：先查列再改，这样每次 open 都执行也是安全的
 * ——新库、已升级的库、升级前的库（在这里改名，行数据保留）都成立。回滚就是把列名照原样改回去。
 */
function migrateJobWorktreeColumn(db: Database): void {
  const columns = db.query("pragma table_info(jobs)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "worktree")) return;
  db.exec("alter table jobs rename column worktree to directory");
}

/**
 * 给 job 追加一条阶段事件（design §10 的阶段时间线）。seq 取当前最大值 +1：同一 job 的事件
 * 由写入顺序定序，不依赖数据库自增。
 */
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

/** 按 seq 顺序读出某个 job 的全部事件。 */
export function listJobEvents(db: Database, jobId: string): { ts: number; kind: string; detail: string | null }[] {
  return db
    .query("select ts, kind, detail from job_events where job_id = ? order by seq")
    .all(jobId) as { ts: number; kind: string; detail: string | null }[];
}
