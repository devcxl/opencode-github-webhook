import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { LEGACY_SCHEMA_SQL } from "../src/store/legacy.ts";
import { applyMigrations, createStoreDatabase } from "../src/store/migrations.ts";
import { tempDbPath } from "./helpers.ts";

/**
 * 两条建库路径必须产出同一张表：
 * - 老库 DDL（`LEGACY_SCHEMA_SQL`：drizzle 接管之前本仓库用的手写 schema）
 * - drizzle 迁移器（`drizzle/` 里的迁移产物，当前生产路径）
 *
 * 这条不变量是给老库打基线的前提：基线等于宣称"老库的形状就是初始迁移的形状"，
 * 这句话必须为真，否则迁移器会跳过建表而库里缺东西。任何一边改了 schema 而另一边
 * 没跟上，这里立刻红。
 */

/** 表名清单：与 `src/store/schema.ts` 一一对应。 */
const TABLES = ["deliveries", "jobs", "job_events", "budget", "issue_state"] as const;

interface ColumnFacts {
  name: string;
  type: string;
  notnull: number;
  pk: number;
  dflt: string | null;
}

function columnsOf(db: Database, table: string): ColumnFacts[] {
  return (db.query(`pragma table_info(${table})`).all() as any[]).map((row) => ({
    name: row.name,
    type: row.type,
    notnull: row.notnull,
    pk: row.pk,
    dflt: row.dflt_value,
  }));
}

/** 索引清单：名字 + 唯一性 + 是否部分索引 + 定义（归一化后比较，忽略引号与空白差异）。 */
function indexesOf(db: Database, table: string): string[] {
  const list = db.query(`pragma index_list(${table})`).all() as any[];
  const sql = db.query("select name, sql from sqlite_master where type = 'index' and tbl_name = ?").all(table) as any[];
  const byName = new Map(sql.map((row) => [row.name, row.sql]));
  return list
    .map((row) => {
      const cols = (db.query(`pragma index_info(${row.name})`).all() as any[])
        .map((info) => info.name)
        .join(",");
      const definition = normalize(byName.get(row.name) ?? "");
      return `${row.name}|unique=${row.unique}|partial=${row.partial}|cols=${cols}|${definition}`;
    })
    .sort();
}

/** 归一化 SQL：去掉引号、空白与大小写差异，只比语义。 */
function normalize(sql: string): string {
  return sql.toLowerCase().replace(/[`"']/g, "").replace(/\s+/g, "");
}

/** 用老库 DDL 建一个库（drizzle 接管之前的形状）。 */
function legacyDb(): Database {
  const client = new Database(tempDbPath(), { create: true });
  client.exec(LEGACY_SCHEMA_SQL);
  return client;
}

/** 用 drizzle 迁移器建一个库。 */
function migratedDb(): Database {
  const client = new Database(tempDbPath(), { create: true });
  client.exec("pragma journal_mode = wal");
  client.exec("pragma busy_timeout = 5000");
  applyMigrations(createStoreDatabase(client));
  return client;
}

describe("schema: 手写 DDL 与 drizzle 迁移器必须产出同一张表", () => {
  test("五张表的每一列都一致（名字、类型、NOT NULL、主键序、默认值）", () => {
    const hand = legacyDb();
    const generated = migratedDb();

    for (const table of TABLES) {
      expect({ table, columns: columnsOf(generated, table) }).toEqual({
        table,
        columns: columnsOf(hand, table),
      });
    }

    hand.close();
    generated.close();
  });

  test("索引一致（名字、唯一性、部分索引标记、列序、定义）", () => {
    const hand = legacyDb();
    const generated = migratedDb();

    for (const table of TABLES) {
      expect({ table, indexes: indexesOf(generated, table) }).toEqual({
        table,
        indexes: indexesOf(hand, table),
      });
    }

    hand.close();
    generated.close();
  });

  test("迁移器记账：跑完之后库里留下迁移记录，再跑一次是幂等的", () => {
    const client = new Database(tempDbPath(), { create: true });
    const db = createStoreDatabase(client);

    applyMigrations(db);
    const first = client.query("select count(*) as n from __drizzle_migrations").get() as { n: number };
    expect(first.n).toBe(1);

    applyMigrations(db);
    const second = client.query("select count(*) as n from __drizzle_migrations").get() as { n: number };
    expect(second.n).toBe(1);

    client.close();
  });
});
