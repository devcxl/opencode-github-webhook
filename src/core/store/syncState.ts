import type { Database } from "bun:sqlite";

export interface SyncState {
  repo: string;
  prCursor: string | null;
  issueCursor: string | null;
  reconciledAt: number | null;
}

/**
 * What the last reconcile cycle saw. Kept as a high-water mark for diagnostics: a cycle always
 * takes a fresh snapshot of the open work, so this is a record of activity, not a page cursor.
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
