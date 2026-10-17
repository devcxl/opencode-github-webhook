import type { Database } from "bun:sqlite";

/**
 * 预算记账：每跑完一次会话就往 (day, kind) 这一格累加 runs/tokens/usd，供日额上限判读
 * （design §9.5）。日期的切分口径是 UTC。
 */

/** 一个 (day, kind) 桶的累计消耗。 */
export interface BudgetUsage {
  day: string;
  kind: string;
  runs: number;
  tokens: number;
  usd: number;
}

/** 某一天的汇总：总量加按 kind 的明细（控制面 status 用的就是这个形状）。 */
export interface BudgetSummary {
  day: string;
  runs: number;
  tokens: number;
  usd: number;
  byKind: Record<string, { runs: number; tokens: number; usd: number }>;
}

/** 时间戳落在哪个 UTC 日（`yyyy-mm-dd`），日额上限按这个口径跨天重置。 */
export function budgetDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/**
 * 把一次会话的消耗累加到 (day, kind) 这一格。每个会话结束后都写，被打断的也写：
 * 只统计成功会话的预算会低估账单。
 */
export function recordBudgetUsage(
  db: Database,
  input: { day: string; kind: string; runs?: number; tokens?: number; usd?: number },
): void {
  db.run(
    `insert into budget (day, kind, runs, tokens, usd) values (?, ?, ?, ?, ?)
     on conflict (day, kind) do update set
       runs = runs + excluded.runs, tokens = tokens + excluded.tokens, usd = usd + excluded.usd`,
    [input.day, input.kind, input.runs ?? 1, input.tokens ?? 0, input.usd ?? 0],
  );
}

/** 某一天的全部花费：按 kind 汇总，也给出总量。 */
export function budgetSummary(db: Database, day: string): BudgetSummary {
  const rows = db
    .query("select kind, runs, tokens, usd from budget where day = ? order by kind")
    .all(day) as { kind: string; runs: number; tokens: number; usd: number }[];

  const summary: BudgetSummary = { day, runs: 0, tokens: 0, usd: 0, byKind: {} };
  for (const row of rows) {
    summary.runs += row.runs;
    summary.tokens += row.tokens;
    summary.usd += row.usd;
    summary.byKind[row.kind] = { runs: row.runs, tokens: row.tokens, usd: row.usd };
  }
  return summary;
}

/** 今天（UTC）已经花掉的美元数；日额闸门读的就是它。 */
export function spentToday(db: Database, now = Date.now()): number {
  return budgetSummary(db, budgetDay(now)).usd;
}
