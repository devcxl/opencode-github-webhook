import type { Database } from "bun:sqlite";
import { baselineExistingDatabase, assertSchemaMatches, type StoreHandle } from "./migrations.ts";

/**
 * 老库（drizzle 接管之前建的库）的兼容路径：把库收敛到"初始迁移的形状"，再打基线。
 *
 * 这段代码有保质期：等所有库都被迁移器接管之后（不再有老库），它连同
 * `LEGACY_SCHEMA_SQL` 一起可以删掉。留着的理由是**不能假设用户已经升级过**——
 * 插件可能几个月没开过。
 */

export const LEGACY_SCHEMA_SQL = `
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

  `;

/**
 * Schema v3 —— `deliveries.via` 记录这条投递从哪条入口进来（`http` 监听器 / `forward` 转发通道）。
 *
 * 存在的理由是把"两条入口各自还用不用"变成可查的数据，而不是凭感觉决定是否删掉其中一条。
 * `add column` 不幂等，所以先查列。
 */
export function migrateDeliveryViaColumn(db: Database): void {
  const columns = db.query("pragma table_info(deliveries)").all() as { name: string }[];
  if (columns.some((column) => column.name === "via")) return;
  db.exec("alter table deliveries add column via text");
}

/**
 * Schema v2 —— 存"这个 job 跑在哪个目录"的列叫 `directory`，不叫 `worktree`：triage 和 reply
 * 会话跑在 scratch 目录里，那本来就不是 git worktree（design §4）。
 *
 * 改名不是幂等操作，所以不能放进 DDL 列表里：先查列再改，这样每次 open 都执行也是安全的
 * ——新库、已升级的库、升级前的库（在这里改名，行数据保留）都成立。回滚就是把列名照原样改回去。
 */
export function migrateJobWorktreeColumn(db: Database): void {
  const columns = db.query("pragma table_info(jobs)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "worktree")) return;
  db.exec("alter table jobs rename column worktree to directory");
}

/**
 * 把老库收敛到"初始迁移的形状"：补齐缺失的表与索引（`create table if not exists` 对已有的表
 * 是空操作，不碰老数据）、补齐历史列、校验形状、最后打基线。
 *
 * 顺序不能换——基线等于宣称"这份库已经是初始迁移的形状"，这句话必须为真。
 */
export function convergeLegacyDatabase(db: Database, store: StoreHandle): void {
  db.exec(LEGACY_SCHEMA_SQL);
  migrateJobWorktreeColumn(db);
  migrateDeliveryViaColumn(db);
  assertSchemaMatches(store);
  baselineExistingDatabase(store);
}
