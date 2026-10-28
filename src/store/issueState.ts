import { and, count, eq, ne, sql } from "drizzle-orm";
import type { StoreHandle } from "./migrations.ts";
import { issueState, jobs } from "./schema.ts";

/**
 * issue_state 读写：把 W2（triage）的结论——intent / confidence / body hash——落库，
 * 供 W3（`ready`）与分类缓存复用（design §4）。
 */

/** 一个 issue 的 triage 结论；`bodyHash` 用来判断正文是否已经变过。 */
export type IssueState = typeof issueState.$inferSelect;

/**
 * W2（triage）到 W3（`ready`）之间唯一的桥：triage 判出的 intent 决定一个 `ready` issue
 * 是走 implement 还是走答复（design §4）。
 */
export function upsertIssueState(
  db: StoreHandle,
  input: { repo: string; number: number; intent: string; confidence: number; bodyHash: string },
  now = Date.now(),
): void {
  db.insert(issueState)
    .values({
      repo: input.repo,
      number: input.number,
      intent: input.intent,
      confidence: input.confidence,
      bodyHash: input.bodyHash,
      triagedAt: now,
    })
    .onConflictDoUpdate({
      target: [issueState.repo, issueState.number],
      set: {
        intent: input.intent,
        confidence: input.confidence,
        bodyHash: input.bodyHash,
        triagedAt: now,
      },
    })
    .run();
}

/** 读某个 issue 的 triage 结论；没有记录返回 null（表示还没 triage 过）。 */
export function getIssueState(db: StoreHandle, repo: string, number: number): IssueState | null {
  return (
    db
      .select()
      .from(issueState)
      .where(and(eq(issueState.repo, repo), eq(issueState.number, number)))
      .get() ?? null
  );
}

/**
 * 成本闸门的支撑数据：一个仓库从某时刻起真正开始过多少个某类 job。
 * 仍在排队的 job 被刻意排除——否则一波 issue 会把整波量拿去和上限比，连上限本来允许的
 * 头几个都会被拒掉。
 */
export function countStartedJobsSince(
  db: StoreHandle,
  input: { repo: string; kind: string; since: number },
): number {
  return (
    db
      .select({ n: count() })
      .from(jobs)
      .where(
        and(
          eq(jobs.repo, input.repo),
          eq(jobs.kind, input.kind),
          sql`${jobs.createdAt} >= ${input.since}`,
          ne(jobs.status, "queued"),
        ),
      )
      .get()?.n ?? 0
  );
}
