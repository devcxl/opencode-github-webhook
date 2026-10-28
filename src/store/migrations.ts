import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import * as schema from "./schema.ts";

/**
 * drizzle 的运行时入口：把 `bun:sqlite` 句柄包成类型化的查询句柄，并按需执行迁移。
 *
 * 迁移产物在 `drizzle/`（`drizzle-kit generate` 的输出），路径相对本文件解析，
 * 因此与进程的工作目录无关——插件被 opencode 从任意目录加载都不会找错地方。
 */

/**
 * 类型化的数据库句柄；行类型由 `src/store/schema.ts` 推导。
 * `$client` 是底下那个 `bun:sqlite` 实例——少数场合（例如查 pragma）需要直接用它。
 */
export type StoreDatabase = BunSQLiteDatabase<typeof schema> & { $client: Database };

/**
 * 存储层函数真正需要的那部分句柄：查询构造器 + 事务。
 *
 * 数据库句柄与**事务句柄**都满足它——所以同一个函数既能接受 `db`，也能接受事务里的 `tx`，
 * 不必为了事务另写一份实现，也就不需要任何类型断言。
 */
export type StoreHandle = Pick<
  BaseSQLiteDatabase<"sync", void, typeof schema>,
  "select" | "insert" | "update" | "delete" | "transaction" | "run"
>;

/** 迁移产物目录。 */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** schema 里的全部表：校验库形状时逐张比对。 */
const SCHEMA_TABLES = [schema.deliveries, schema.jobs, schema.jobEvents, schema.budget, schema.issueState];

/**
 * 把已有的 `bun:sqlite` 句柄包成 drizzle 句柄。连接的生命周期仍归调用方管
 * （drizzle 不接管 close，也不重设 pragma）。
 */
export function createStoreDatabase(client: Database): StoreDatabase {
  return drizzle({ client, schema }) as StoreDatabase;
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

/** 迁移记账表的名字：drizzle 自己的约定。 */
const MIGRATIONS_TABLE = "__drizzle_migrations";

/** 库里有没有这张表。 */
export function hasMigrationsTable(client: Database): boolean {
  const row = client.query("select 1 from sqlite_master where type = 'table' and name = ?").get(MIGRATIONS_TABLE);
  return row !== null;
}

/**
 * 初始迁移的记账信息：tag、时间戳、内容哈希。
 *
 * 哈希算法与 drizzle 迁移器内部一致（迁移文件内容的 sha256 十六进制），所以将来换到
 * 要求哈希匹配的 drizzle 版本时，基线行照样能被认出来。
 */
export function initialMigration(): { tag: string; createdAt: number; hash: string } | null {
  const journalPath = join(MIGRATIONS_FOLDER, "meta", "_journal.json");
  if (!existsSync(journalPath)) return null;
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries?: { tag: string; when: number }[] };
  const entry = journal.entries?.[0];
  if (!entry) return null;
  const migrationPath = join(MIGRATIONS_FOLDER, `${entry.tag}.sql`);
  if (!existsSync(migrationPath)) return null;
  const hash = createHash("sha256").update(readFileSync(migrationPath, "utf8")).digest("hex");
  return { tag: entry.tag, createdAt: entry.when, hash };
}

/**
 * 给老库打基线：把初始迁移记成"已应用"，迁移器就不会再跑它（那会撞"表已存在"）。
 *
 * 基线只认**形状已经对齐的老库**——调用方必须先补齐历史列、再校验形状（见
 * `assertSchemaMatches`）。基线打歪的后果是库停在半新半旧的 schema 上，所以这一步
 * 之前必须有校验。
 */
export function baselineExistingDatabase(db: StoreHandle): void {
  const initial = initialMigration();
  if (!initial) return; // 没有迁移产物：没有可记账的东西
  db.run(sql`create table if not exists ${sql.identifier(MIGRATIONS_TABLE)} (
    id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric
  )`);
  db.run(
    sql`insert into ${sql.identifier(MIGRATIONS_TABLE)} (hash, created_at) values (${initial.hash}, ${initial.createdAt})`,
  );
}

/**
 * 校验库的形状与 schema 定义对得上：对不上就抛错。
 *
 * 这是打基线之前的安全网——宁可明确报错，也不要在一个形状不对的库上记账。对比只看
 * 列的名字、类型、非空性与主键；**主键列允许是 nullable**，因为老库的 `TEXT PRIMARY KEY`
 * 在 SQLite 里不隐含 NOT NULL（这是历史形状，不是错误）。
 */
export function assertSchemaMatches(db: StoreHandle): void {
  const problems: string[] = [];
  const client = (db as StoreDatabase).$client;
  for (const table of SCHEMA_TABLES) {
    const config = getTableConfig(table);
    const actual = client.query(`pragma table_info(${config.name})`).all() as {
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }[];
    if (actual.length === 0) {
      problems.push(`缺少表 ${config.name}`);
      continue;
    }
    const actualByName = new Map(actual.map((column) => [column.name, column]));
    for (const column of config.columns) {
      const found = actualByName.get(column.name);
      if (!found) {
        problems.push(`${config.name} 缺少列 ${column.name}`);
        continue;
      }
      if (found.type.toLowerCase() !== column.getSQLType().toLowerCase()) {
        problems.push(`${config.name}.${column.name} 类型是 ${found.type}，schema 说是 ${column.getSQLType()}`);
      }
      if (column.primary) continue; // 主键列的老库形状允许 nullable，见函数注释
      if (Boolean(column.notNull) !== Boolean(found.notnull)) {
        problems.push(`${config.name}.${column.name} 的非空性与 schema 不一致`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`库的形状与 schema 不一致：${problems.join("；")}`);
  }
}
