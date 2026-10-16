import type { Database } from "bun:sqlite";

export interface BudgetUsage {
  day: string;
  kind: string;
  runs: number;
  tokens: number;
  usd: number;
}

export interface BudgetSummary {
  day: string;
  runs: number;
  tokens: number;
  usd: number;
  byKind: Record<string, { runs: number; tokens: number; usd: number }>;
}

export function budgetDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/**
 * Add one session's consumption to the (day, kind) row. Written after every session, including the
 * ones that were cut short: a budget that only counts successes would understate the bill.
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

/** Everything spent on a day, per task kind and in total. */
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

export function spentToday(db: Database, now = Date.now()): number {
  return budgetSummary(db, budgetDay(now)).usd;
}
