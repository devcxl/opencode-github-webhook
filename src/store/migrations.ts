import { Database } from "bun:sqlite";
import { fileURLToPath } from "node:url";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import * as schema from "./schema.ts";

/**
 * drizzle 的运行时入口：把 `bun:sqlite` 句柄包成类型化的查询句柄，并按需执行迁移。
 *
 * 迁移产物在 `drizzle/`（`drizzle-kit generate` 的输出），路径相对本文件解析，
 * 因此与进程的工作目录无关——插件被 opencode 从任意目录加载都不会找错地方。
 */

/** 类型化的数据库句柄；行类型由 `src/store/schema.ts` 推导。 */
export type StoreDatabase = BunSQLiteDatabase<typeof schema>;

/** 迁移产物目录。 */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/**
 * 把已有的 `bun:sqlite` 句柄包成 drizzle 句柄。连接的生命周期仍归调用方管
 * （drizzle 不接管 close，也不重设 pragma）。
 */
export function createStoreDatabase(client: Database): StoreDatabase {
  return drizzle({ client, schema });
}

/**
 * 把库里还没应用的迁移跑掉。已应用的由 `__drizzle_migrations` 表记账，重复调用是幂等的。
 *
 * 注意：这个函数只管"往前推进"，不管"从老 schema 迁移过来"——老库的接入（补列 + 基线）
 * 是 `src/store/db.ts` 的责任，两者分工不同。
 */
export function applyMigrations(db: StoreDatabase): void {
  migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}
