import type { Database } from "bun:sqlite";

/**
 * issue_state 读写：把 W2（triage）的结论——intent / confidence / body hash——落库，
 * 供 W3（`ready`）与分类缓存复用（design §4）。
 */

/** 一个 issue 的 triage 结论；`bodyHash` 用来判断正文是否已经变过。 */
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
 * W2（triage）到 W3（`ready`）之间唯一的桥：triage 判出的 intent 决定一个 `ready` issue
 * 是走 implement 还是走答复（design §4）。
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

/** 读某个 issue 的 triage 结论；没有记录返回 null（表示还没 triage 过）。 */
export function getIssueState(db: Database, repo: string, number: number): IssueState | null {
  const row = db.query("select * from issue_state where repo = ? and number = ?").get(repo, number) as IssueStateRow | null;
  return row ? toIssueState(row) : null;
}

/**
 * 成本闸门的支撑数据：一个仓库从某时刻起真正开始过多少个某类 job。
 * 仍在排队的 job 被刻意排除——否则一波 issue 会把整波量拿去和上限比，连上限本来允许的
 * 头几个都会被拒掉。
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
