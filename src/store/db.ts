import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { eq, sql } from "drizzle-orm";
import {
  applyMigrations,
  assertSchemaMatches,
  baselineExistingDatabase,
  createStoreDatabase,
  hasMigrationsTable,
  type StoreDatabase,
  type StoreHandle,
} from "./migrations.ts";
import { jobEvents } from "./schema.ts";

/**
 * 历史 DDL —— **drizzle 接管之前**本仓库建库用的手写 schema（schema v1，2026-10 之前）。
 *
 * 它现在只做三件事：① 给老库补齐缺失的表时说明"老库长什么样"；② 作为
 * `test/store-schema.test.ts` 的比对基准，证明 drizzle 的 schema 定义与历史形状**逐列一致**
 * ——这是给老库打基线的前提；③ 新库不再用它建，由 `drizzle/` 里的迁移产物建。
 *
 * 注意它与初始迁移等价：所以老库收敛完就能安全地打基线——基线之后迁移器认为初始迁移
 * 已经做过，不会去撞"表已存在"。
 *
 * 保留的细节：drizzle 的 `.primaryKey()` 必定带 NOT NULL，所以这里的主键列也写明 not null；
 * SQLite 的 `TEXT PRIMARY KEY` 并不隐含 NOT NULL，不写明的话 NULL 主键会被放行
 * （而 NULL 在唯一索引里互不相等，能插进多行）。这是一次收紧：主键为 NULL 本来就只能是 bug。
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
 * 存储不可用：库打不开、迁移失败、或库的形状与 schema 对不上。
 *
 * 单独一个错误类型，是为了让插件能**降级启动**：存储坏了不该让插件整个加载失败——
 * 护栏（design §8.2）必须继续工作，那是安全能力，不是功能（见 `src/host/plugin.ts`）。
 */
export class StorageUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StorageUnavailableError";
  }
}

/**
 * 打开（必要时创建）数据库：先建出父目录，开 WAL 与 5s busy_timeout（多实例共享同一个库），
 * 再把 schema 带到当前状态。
 *
 * 失败一律抛 `StorageUnavailableError`，并且不留下一只开着的句柄。
 */
export function openDatabase(path: string): StoreDatabase {
  mkdirSync(dirname(path), { recursive: true });
  let db: Database | undefined;
  try {
    db = new Database(path, { create: true });
    db.exec("pragma journal_mode = wal");
    db.exec("pragma busy_timeout = 5000");
    bringSchemaUpToDate(db);
  } catch (error) {
    db?.close();
    throw new StorageUnavailableError(
      `存储不可用（${path}）：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return createStoreDatabase(db);
}

/**
 * 把库带到当前 schema。三条路径：
 *
 * 1. **新库**（一张表都没有）→ 迁移器按 `drizzle/` 里的迁移产物建表。
 * 2. **老库**（有自己的表，但没有迁移记账表）→ 先补齐历史列（`worktree` → `directory`、
 *    补 `deliveries.via`），再校验形状，最后给初始迁移打基线——基线之后迁移器认为初始
 *    迁移已经做过，不会去撞"表已存在"。
 * 3. **迁移器管过的库**（有记账表）→ 迁移器直接往前推。
 */
function bringSchemaUpToDate(db: Database): void {
  const store = createStoreDatabase(db);

  if (hasMigrationsTable(db)) {
    applyMigrations(store);
    return;
  }

  if (hasUserTables(db)) {
    // 老库：收敛形状 → 校验 → 打基线。顺序不能换——基线是"这份库已经是初始迁移的形状"
    // 这句话的书面形式，形状没对齐就记账，等于把错误固化下来。
    //
    // 收敛做三件事：① 用老库 DDL 补齐**缺失的表与索引**（`create table if not exists`
    // 对已有的表是空操作，所以不会碰老数据）；② 补齐历史列；③ 校验形状。
    db.exec(LEGACY_SCHEMA_SQL);
    migrateJobWorktreeColumn(db);
    migrateDeliveryViaColumn(db);
    assertSchemaMatches(store);
    baselineExistingDatabase(store);
  }

  applyMigrations(store);
}

/**
 * 库里有没有"自己的表"。判据是：存在一张既不是 sqlite 内置、也不是迁移记账表的表。
 *
 * 不能只看某一张具体的表——老库可能只有 `jobs`（测试里的升级 fixture 就是这样），
 * 那样就会被误判成新库，然后迁移器去建已经存在的表，直接失败。
 */
function hasUserTables(db: Database): boolean {
  const row = db
    .query(
      "select 1 from sqlite_master where type = 'table' and name not like 'sqlite_%' and name <> '__drizzle_migrations' limit 1",
    )
    .get();
  return row !== null;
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
