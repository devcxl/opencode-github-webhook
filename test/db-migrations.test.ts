import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDatabase } from "../src/core/store/db.ts";
import { tempDbPath } from "./helpers.ts";

/**
 * 迁移契约：openDatabase 无论是面对全新文件还是升级前的旧文件，都必须产出当前 schema，且不丢数据行。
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

function columnsOf(db: Database): string[] {
  return (db.query("pragma table_info(jobs)").all() as { name: string }[]).map((column) => column.name);
}

describe("database migrations", () => {
  test("a fresh database gets the current schema (directory, not worktree)", () => {
    const db = openDatabase(tempDbPath());
    expect(columnsOf(db)).toContain("directory");
    expect(columnsOf(db)).not.toContain("worktree");
    db.close();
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
      .query("select session_id, directory from jobs where id = 'job-1'")
      .get() as { session_id: string; directory: string };
    expect(row).toEqual({
      session_id: "ses_1",
      directory: "/home/u/.local/state/opencode-github-webhook/scratch/devcxl__xxxxxxxx",
    });
    db.close();

    // 再次打开会重新执行那道守卫：不报错，也不会重复改名。
    const again = openDatabase(path);
    expect(columnsOf(again)).toContain("directory");
    again.close();
  });
});
