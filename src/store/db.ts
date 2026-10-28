import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { convergeLegacyDatabase } from "./legacy.ts";
import {
  applyMigrations,
  createStoreDatabase,
  hasMigrationsTable,
  type StoreDatabase,
} from "./migrations.ts";

/**
 * store 的入口：打开（必要时创建）SQLite 库，并把 schema 带到当前状态（design §4）。
 *
 * 建表与迁移由 drizzle 负责（schema 的真相来源是 `src/store/schema.ts`，迁移产物在
 * `drizzle/`）；老库的兼容在 `src/store/legacy.ts`。
 */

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
 * 2. **老库**（有自己的表，但没有迁移记账表）→ 先收敛形状（补表、补列、校验），
 *    再给初始迁移打基线——基线之后迁移器认为初始迁移已经做过，不会去撞"表已存在"。
 * 3. **迁移器管过的库**（有记账表）→ 迁移器直接往前推。
 */
function bringSchemaUpToDate(db: Database): void {
  const store = createStoreDatabase(db);

  if (hasMigrationsTable(db)) {
    applyMigrations(store);
    return;
  }

  if (hasUserTables(db)) {
    convergeLegacyDatabase(db, store);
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
