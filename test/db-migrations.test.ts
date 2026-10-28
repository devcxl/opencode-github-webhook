import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { StorageUnavailableError, openDatabase } from "../src/store/db.ts";
import { LEGACY_SCHEMA_SQL } from "../src/store/legacy.ts";
import { initialMigration } from "../src/store/migrations.ts";
import { tempDbPath } from "./helpers.ts";

/**
 * 迁移契约：openDatabase 面对三种库，都必须产出当前 schema，且不丢数据行。
 *
 * 1. 全新文件 → 迁移器按迁移产物建表；
 * 2. drizzle 接管之前的老库 → 补齐历史列、给初始迁移打基线（**不重建表**，行必须还在）；
 * 3. 形状不对的库 → 明确报错（StorageUnavailableError），绝不静默记账。
 *
 * worktree → directory 重命名是第一个自身不幂等的迁移，因此由一次列检查守卫——这里就钉住这道守卫。
 */

/** schema v1 创建 jobs 表时的样子（刻意冻结：它就是升级 fixture）。 */
const V1_SCHEMA = `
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
`;

function columnsOf(db: { $client: Database }): string[] {
  return (db.$client.query("pragma table_info(jobs)").all() as { name: string }[]).map((column) => column.name);
}

describe("database migrations", () => {
  test("a fresh database gets the current schema (directory, not worktree)", () => {
    const db = openDatabase(tempDbPath());
    expect(columnsOf(db)).toContain("directory");
    expect(columnsOf(db)).not.toContain("worktree");
    db.$client.close();
  });

  test("a pre-upgrade database is renamed in place, keeping its rows", () => {
    const path = tempDbPath();
    const old = new Database(path, { create: true });
    old.exec(V1_SCHEMA);
    old.run(
      `insert into jobs (id, kind, repo, target_number, dedupe_key, priority, status, payload, session_id, worktree, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "job-1",
        "triage",
        "devcxl/xxxxxxxx",
        11,
        "triage:devcxl/xxxxxxxx#11@hash",
        10,
        "succeeded",
        "{}",
        "ses_1",
        "/home/u/.local/state/opencode-github-webhook/scratch/devcxl__xxxxxxxx",
        1_700_000_000_000,
      ],
    );
    old.close();

    const db = openDatabase(path);
    expect(columnsOf(db)).toContain("directory");
    expect(columnsOf(db)).not.toContain("worktree");
    const row = db
      .$client.query("select session_id, directory from jobs where id = 'job-1'")
      .get() as { session_id: string; directory: string };
    expect(row).toEqual({
      session_id: "ses_1",
      directory: "/home/u/.local/state/opencode-github-webhook/scratch/devcxl__xxxxxxxx",
    });
    db.$client.close();

    // 再次打开会重新执行那道守卫：不报错，也不会重复改名。
    const again = openDatabase(path);
    expect(columnsOf(again)).toContain("directory");
    again.$client.close();
  });

  test("a fresh database is created by the migration, and the migration is recorded", () => {
    const db = openDatabase(tempDbPath());

    const tables = (db.$client.query("select name from sqlite_master where type = 'table' order by name").all() as {
      name: string;
    }[]).map((row) => row.name);
    expect(tables).toEqual(["__drizzle_migrations", "budget", "deliveries", "issue_state", "job_events", "jobs"]);

    const recorded = db.$client.query("select hash, created_at from __drizzle_migrations").all() as {
      hash: string;
      created_at: number;
    }[];
    const initial = initialMigration();
    expect(recorded).toHaveLength(1);
    expect(initial).not.toBeNull();
    expect(recorded[0]!.hash).toBe(initial!.hash);
    expect(recorded[0]!.created_at).toBe(initial!.createdAt);

    db.$client.close();
  });

  test("a legacy database is baselined, not rebuilt: rows and columns survive", () => {
    const path = tempDbPath();
    const old = new Database(path, { create: true });
    old.exec(LEGACY_SCHEMA_SQL);
    old.exec("alter table jobs rename column directory to worktree"); // 回到 v1 的列名
    old.run(
      `insert into jobs (id, kind, repo, target_number, dedupe_key, priority, status, payload, session_id, worktree, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "job-legacy",
        "triage",
        "devcxl/xxxxxxxx",
        11,
        "triage:devcxl/xxxxxxxx#11@hash",
        10,
        "succeeded",
        "{}",
        "ses_1",
        "/tmp/scratch",
        1_700_000_000_000,
      ],
    );
    old.close();

    const db = openDatabase(path);

    // 老列改名到位，行还在。
    expect(columnsOf(db)).toContain("directory");
    expect(columnsOf(db)).not.toContain("worktree");
    const row = db.$client.query("select session_id, directory from jobs where id = 'job-legacy'").get() as {
      session_id: string;
      directory: string;
    };
    expect(row).toEqual({ session_id: "ses_1", directory: "/tmp/scratch" });

    // 基线：初始迁移被记成"已应用"，所以迁移器没有去重建表（表都在，数据也在）。
    const recorded = db.$client.query("select count(*) as n from __drizzle_migrations").get() as { n: number };
    expect(recorded.n).toBe(1);

    db.$client.close();
  });

  test("a database whose shape contradicts the schema is refused, not baselined", () => {
    const path = tempDbPath();
    const broken = new Database(path, { create: true });
    broken.exec(LEGACY_SCHEMA_SQL);
    broken.exec("alter table deliveries drop column reason"); // 少一列，且补不回来
    broken.close();

    expect(() => openDatabase(path)).toThrow(StorageUnavailableError);
  });

  test("a broken migration bookkeeping table makes storage unavailable", () => {
    const path = tempDbPath();
    const broken = new Database(path, { create: true });
    broken.exec("create table __drizzle_migrations (nonsense text)");
    broken.close();

    expect(() => openDatabase(path)).toThrow(StorageUnavailableError);
  });
});
