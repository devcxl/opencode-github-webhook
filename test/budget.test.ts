import { describe, expect, test } from "bun:test";
import { budgetDay, budgetSummary, recordBudgetUsage, spentToday } from "../src/store/budget.ts";
import { openDatabase } from "../src/store/db.ts";
import { tempDbPath } from "./helpers.ts";

describe("budget store", () => {
  test("accumulates per day and kind", () => {
    const db = openDatabase(tempDbPath());
    const day = budgetDay(Date.now());

    recordBudgetUsage(db, { day, kind: "review", tokens: 1000, usd: 0.05 });
    recordBudgetUsage(db, { day, kind: "review", tokens: 500, usd: 0.02 });
    recordBudgetUsage(db, { day, kind: "ready", tokens: 200, usd: 0.01 });

    const summary = budgetSummary(db, day);
    expect(summary).toMatchObject({ day, runs: 3, tokens: 1700 });
    expect(summary.usd).toBeCloseTo(0.08, 6);
    expect(summary.byKind.review).toEqual({ runs: 2, tokens: 1500, usd: expect.closeTo(0.07, 6) });
    expect(summary.byKind.ready).toEqual({ runs: 1, tokens: 200, usd: 0.01 });
    expect(spentToday(db, Date.now())).toBeCloseTo(0.08, 6);
    db.$client.close();
  });

  test("keeps days apart and reports zeros for an untouched day", () => {
    const db = openDatabase(tempDbPath());
    recordBudgetUsage(db, { day: "2026-01-01", kind: "review", usd: 1.5 });
    recordBudgetUsage(db, { day: "2026-01-02", kind: "review", usd: 0.25 });

    expect(budgetSummary(db, "2026-01-01").usd).toBe(1.5);
    expect(budgetSummary(db, "2026-01-02").usd).toBe(0.25);
    expect(budgetSummary(db, "2026-01-03")).toMatchObject({ runs: 0, tokens: 0, usd: 0, byKind: {} });
    db.$client.close();
  });

  test("counts a session that spent nothing without inflating totals", () => {
    const db = openDatabase(tempDbPath());
    const day = budgetDay(Date.now());
    recordBudgetUsage(db, { day, kind: "triage" });
    expect(budgetSummary(db, day)).toMatchObject({ runs: 1, tokens: 0, usd: 0 });
    db.$client.close();
  });
});
