import type { Database } from "bun:sqlite";

export interface IssueState {
  repo: string;
  number: number;
  intent: string | null;
  confidence: number | null;
  bodyHash: string | null;
  triagedAt: number | null;
}

interface IssueStateRow {
  repo: string;
  number: number;
  intent: string | null;
  confidence: number | null;
  body_hash: string | null;
  triaged_at: number | null;
}

function toIssueState(row: IssueStateRow): IssueState {
  return {
    repo: row.repo,
    number: row.number,
    intent: row.intent,
    confidence: row.confidence,
    bodyHash: row.body_hash,
    triagedAt: row.triaged_at,
  };
}

/**
 * The only bridge from W2 (triage) to W3 (`ready`): the intent decided while triaging is what
 * decides whether a `ready` issue gets implemented or answered (design §4).
 */
export function upsertIssueState(
  db: Database,
  input: { repo: string; number: number; intent: string; confidence: number; bodyHash: string },
  now = Date.now(),
): void {
  db.run(
    `insert into issue_state (repo, number, intent, confidence, body_hash, triaged_at)
     values (?, ?, ?, ?, ?, ?)
     on conflict (repo, number) do update set
       intent = excluded.intent, confidence = excluded.confidence,
       body_hash = excluded.body_hash, triaged_at = excluded.triaged_at`,
    [input.repo, input.number, input.intent, input.confidence, input.bodyHash, now],
  );
}

export function getIssueState(db: Database, repo: string, number: number): IssueState | null {
  const row = db.query("select * from issue_state where repo = ? and number = ?").get(repo, number) as IssueStateRow | null;
  return row ? toIssueState(row) : null;
}

/**
 * Cost guard support: how many jobs of a kind this repository actually started since a timestamp.
 * Jobs still waiting in the queue are excluded on purpose — otherwise a burst of issues would
 * compare the whole burst against the cap and refuse every one of them, including the first ones
 * that the cap is meant to allow.
 */
export function countStartedJobsSince(
  db: Database,
  input: { repo: string; kind: string; since: number },
): number {
  const row = db
    .query(
      "select count(*) as n from jobs where repo = ? and kind = ? and created_at >= ? and status <> 'queued'",
    )
    .get(input.repo, input.kind, input.since) as { n: number };
  return row.n;
}
