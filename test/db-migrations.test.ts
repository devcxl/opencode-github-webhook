import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openDatabase } from "../src/core/store/db.ts";
import { tempDbPath } from "./helpers.ts";

/**
 * The migration contract: openDatabase must produce the current schema from both a fresh file and
 * a pre-upgrade one, without losing rows. The worktree → directory rename is the first migration
 * that is not idempotent by itself, so it is guarded by a column check — this pins that guard.
 */

/** The jobs table as schema v1 created it (frozen on purpose: this is the upgrade fixture). */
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

    // Re-opening runs the guard again: no error, no double rename.
    const again = openDatabase(path);
    expect(columnsOf(again)).toContain("directory");
    again.close();
  });
});
