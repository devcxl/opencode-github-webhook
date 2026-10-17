import type { Database } from "bun:sqlite";

/**
 * sync_state 读写：记录每个仓库最近一次 reconcile 看到的水位，只作诊断用（design §4、§9.4）。
 */

/** 某个仓库最近一次 reconcile 的观测结果。 */
export interface SyncState {
  repo: string;
  prCursor: string | null;
  issueCursor: string | null;
  reconciledAt: number | null;
}

/**
 * 记录最近一次 reconcile 看到了什么。作为诊断用的水位保留：每个周期都会重新拉一份当前
 * 未完成工作的快照，所以这是活动记录，不是翻页游标。
 */
export function upsertSyncState(
  db: Database,
  input: { repo: string; prCursor?: string | null; issueCursor?: string | null; reconciledAt: number },
): void {
  db.run(
    `insert into sync_state (repo, pr_cursor, issue_cursor, reconciled_at) values (?, ?, ?, ?)
     on conflict (repo) do update set
       pr_cursor = excluded.pr_cursor, issue_cursor = excluded.issue_cursor, reconciled_at = excluded.reconciled_at`,
    [input.repo, input.prCursor ?? null, input.issueCursor ?? null, input.reconciledAt],
  );
}

/** 读某个仓库的 reconcile 水位；没记录过返回 null。 */
export function getSyncState(db: Database, repo: string): SyncState | null {
  const row = db.query("select * from sync_state where repo = ?").get(repo) as
    | { repo: string; pr_cursor: string | null; issue_cursor: string | null; reconciled_at: number | null }
    | null;
  if (!row) return null;
  return {
    repo: row.repo,
    prCursor: row.pr_cursor,
    issueCursor: row.issue_cursor,
    reconciledAt: row.reconciled_at,
  };
}
