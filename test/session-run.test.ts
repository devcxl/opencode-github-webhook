import { describe, expect, test } from "bun:test";
import { ContractSessionError, runContractSession, type ContractSessionInput } from "../src/core/jobs/session-run.ts";
import { createLogger } from "../src/core/log.ts";
import { reviewResult } from "../src/core/output/schema.ts";
import type { BotSessionRuntime, CreateSessionInput, WaitOptions } from "../src/core/session/runtime.ts";
import { budgetDay, budgetSummary, recordBudgetUsage } from "../src/core/store/budget.ts";
import { listJobEvents, openDatabase } from "../src/core/store/db.ts";
import { tempDbPath } from "./helpers.ts";

const logger = createLogger({ level: "error", write: () => {} });

interface State {
  waitMs: number;
  texts: string[];
  sessions: CreateSessionInput[];
  prompts: string[];
  interrupts: string[];
  cost: { usd: number; tokens: number };
  guardActive: boolean;
  lastMessageId: string | null;
  counter: number;
  costCalls: number;
}

let state: State;

function reset(options: {
  text: string | string[];
  cost?: { usd: number; tokens: number };
  guardActive?: boolean;
  waitMs?: number;
}) {
  state = {
    waitMs: options.waitMs ?? 0,
    texts: Array.isArray(options.text) ? [...options.text] : [options.text],
    sessions: [],
    prompts: [],
    interrupts: [],
    cost: options.cost ?? { usd: 0.01, tokens: 500 },
    guardActive: options.guardActive ?? true,
    lastMessageId: null,
    counter: 0,
    costCalls: 0,
  };
}

function makeRuntime(): BotSessionRuntime {
  return {
    async createSession(input) {
      state.sessions.push(input);
      return { id: "ses_budget_1" };
    },
    async ensureLocationActive() {
      return state.guardActive;
    },
    async prompt(_sessionID, text) {
      state.prompts.push(text);
    },
    async wait(_sessionID, options: WaitOptions) {
      void options;
      // 真实会话要花时间；预算轮询器得有个窗口才观察得到。
      if (state.waitMs > 0) await new Promise((resolve) => setTimeout(resolve, state.waitMs));
      return "idle";
    },
    async interrupt(sessionID) {
      state.interrupts.push(sessionID);
    },
    lastAssistantMessageId() {
      return state.lastMessageId;
    },
    async waitForAssistantText() {
      state.lastMessageId = `msg_${++state.counter}`;
      return state.texts.shift() ?? "";
    },
    async cost() {
      state.costCalls += 1;
      return state.cost;
    },
    ownsSession() {
      return true;
    },
    forget() {},
  };
}

const VALID = ["```json", JSON.stringify({ summary: "ok", verdict: "ok", comments: [] }), "```"].join("\n");

interface CapturedLine {
  level?: string;
  msg?: string;
  [key: string]: unknown;
}

/** 复用 logger 的 write 注入缝：只捕获行，不写 stdout。 */
function captureDebug(): { lines: CapturedLine[]; logger: ReturnType<typeof createLogger> } {
  const lines: CapturedLine[] = [];
  const captured = createLogger({
    level: "debug",
    write: (line) => lines.push(JSON.parse(line) as CapturedLine),
  });
  return { lines, logger: captured };
}

function sessionDebugCount(lines: CapturedLine[]): number {
  return lines.filter((line) => line.level === "debug" && line.msg?.startsWith("会话：")).length;
}

async function run(
  db: ReturnType<typeof openDatabase>,
  options: {
    perJobUsd?: number;
    dailyUsd?: number;
    perJobTokens?: number;
    dailyTokens?: number;
    budget?: boolean;
    budgetPollMs?: number;
    logger?: ReturnType<typeof createLogger>;
  } = {},
): Promise<{ ok: boolean; error?: unknown }> {
  const input: ContractSessionInput<unknown> = {
    db,
    jobId: "job-1",
    title: "Review PR #1 — devcxl/xxxxxxxx",
    agent: "gh-review",
    directory: "/tmp/ghw-test-worktrees/job-1",
    metadata: {},
    timeoutMs: 1000,
    prompt: "review this",
    retryPrompt: (errors) => `retry because ${errors.join("; ")}`,
    schema: reviewResult,
    ...(options.budget === false
      ? {}
      : {
          budget: {
            db,
            kind: "review",
            perJobUsd: options.perJobUsd ?? 1,
            dailyUsd: options.dailyUsd ?? 10,
            perJobTokens: options.perJobTokens ?? 10_000_000,
            dailyTokens: options.dailyTokens ?? 100_000_000,
          },
        }),
  };
  try {
    await runContractSession(
      { runtime: makeRuntime(), logger: options.logger ?? logger, budgetPollMs: options.budgetPollMs ?? 5 },
      input,
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

describe("contract session under budget ceilings", () => {
  test("interrupts a session that costs more than one job may", async () => {
    reset({ text: VALID, cost: { usd: 0.5, tokens: 900 }, waitMs: 200 });
    const db = openDatabase(tempDbPath());

    const { ok, error } = await run(db, { perJobUsd: 0.1 });

    expect(ok).toBe(false);
    expect(error).toBeInstanceOf(ContractSessionError);
    expect(error).toMatchObject({ status: "expired", reason: "budget", sessionId: "ses_budget_1" });
    expect((error as ContractSessionError).spend).toMatchObject({ usd: 0.5, limitUsd: 0.1, tripped: "usd" });
    expect(state.interrupts).toEqual(["ses_budget_1"]);
    expect(listJobEvents(db, "job-1").map((event) => event.kind)).toContain("budget-exceeded");
    // 花掉的钱照样入账：只统计成功任务的预算等于说谎。
    expect(budgetSummary(db, budgetDay(Date.now())).usd).toBeCloseTo(0.5, 6);
    db.close();
  });

  test("refuses to start at all once today's ceiling is reached", async () => {
    reset({ text: VALID });
    const db = openDatabase(tempDbPath());
    recordBudgetUsage(db, { day: budgetDay(Date.now()), kind: "review", tokens: 10, usd: 5 });

    const { ok, error } = await run(db, { dailyUsd: 5 });

    expect(ok).toBe(false);
    expect(error).toMatchObject({ status: "expired", reason: "daily-cap" });
    expect((error as ContractSessionError).spend).toMatchObject({ usd: 5, limitUsd: 5, tripped: "usd" });
    expect(state.sessions).toHaveLength(0); // 什么都没启动
    expect(state.prompts).toHaveLength(0);
    db.close();
  });

  test("stops on the token ceiling even when the provider reports no cost", async () => {
    // 这是作者机器上的真实情况：cost 恒为 0，只看美元的闸门永远不会触发。
    reset({ text: VALID, cost: { usd: 0, tokens: 50_000 }, waitMs: 200 });
    const db = openDatabase(tempDbPath());

    const { ok, error } = await run(db, { perJobTokens: 1000 });

    expect(ok).toBe(false);
    expect(error).toMatchObject({ status: "expired", reason: "budget" });
    expect((error as ContractSessionError).spend).toMatchObject({
      tripped: "tokens",
      tokens: 50_000,
      limitTokens: 1000,
      usd: 0,
      limitUsd: 1,
    });
    expect(state.interrupts).toEqual(["ses_budget_1"]);
    db.close();
  });

  test("refuses to start once today's tokens reached the ceiling", async () => {
    reset({ text: VALID });
    const db = openDatabase(tempDbPath());
    const day = budgetDay(Date.now());
    recordBudgetUsage(db, { day, kind: "review", tokens: 100_000, usd: 0 });

    const { ok, error } = await run(db, { dailyTokens: 50_000 });

    expect(ok).toBe(false);
    expect(error).toMatchObject({ status: "expired", reason: "daily-cap" });
    expect((error as ContractSessionError).spend).toMatchObject({ tripped: "tokens", tokens: 100_000 });
    expect(state.sessions).toHaveLength(0);
    db.close();
  });

  test("runs normally and records usage while under the ceilings", async () => {
    reset({ text: VALID, cost: { usd: 0.02, tokens: 700 } });
    const db = openDatabase(tempDbPath());

    const { ok } = await run(db, { perJobUsd: 1, dailyUsd: 10 });

    expect(ok).toBe(true);
    const summary = budgetSummary(db, budgetDay(Date.now()));
    expect(summary).toMatchObject({ runs: 1, tokens: 700 });
    expect(summary.usd).toBeCloseTo(0.02, 6);
    expect(summary.byKind.review).toMatchObject({ runs: 1 });
    db.close();
  });

  test("no budget configured means no ceiling and no accounting", async () => {
    reset({ text: VALID, cost: { usd: 99, tokens: 10 } });
    const db = openDatabase(tempDbPath());

    const { ok } = await run(db, { budget: false });

    expect(ok).toBe(true);
    expect(budgetSummary(db, budgetDay(Date.now())).runs).toBe(0);
    db.close();
  });

  test("logs the budget stop reason once when a session outspends one job", async () => {
    const capture = captureDebug();
    reset({ text: VALID, cost: { usd: 0.5, tokens: 900 }, waitMs: 200 });
    const db = openDatabase(tempDbPath());

    const { ok, error } = await run(db, { perJobUsd: 0.1, budgetPollMs: 5, logger: capture.logger });

    expect(ok).toBe(false);
    expect(error).toMatchObject({ status: "expired", reason: "budget" });
    const stopLines = capture.lines.filter((line) => line.msg === "会话：单任务预算超限，打断会话");
    expect(stopLines).toHaveLength(1);
    expect(stopLines[0]).toMatchObject({
      level: "debug",
      sessionId: "ses_budget_1",
      tripped: "usd",
      spend: { usd: 0.5, limitUsd: 0.1, tokens: 900, limitTokens: 10_000_000 },
    });
    db.close();
  });

  test("does not emit a debug line per budget poll tick", async () => {
    const fast = captureDebug();
    reset({ text: VALID, cost: { usd: 0.01, tokens: 10 }, waitMs: 200 });
    const fastDb = openDatabase(tempDbPath());
    expect((await run(fastDb, { budgetPollMs: 5, logger: fast.logger })).ok).toBe(true);
    const fastPolls = state.costCalls;
    fastDb.close();

    const slow = captureDebug();
    reset({ text: VALID, cost: { usd: 0.01, tokens: 10 }, waitMs: 200 });
    const slowDb = openDatabase(tempDbPath());
    expect((await run(slowDb, { budgetPollMs: 50, logger: slow.logger })).ok).toBe(true);
    const slowPolls = state.costCalls;
    slowDb.close();

    // 两次轮询频率差了十倍，成本采样次数随之变化……
    expect(fastPolls).toBeGreaterThan(slowPolls);
    expect(sessionDebugCount(fast.lines)).toBeLessThan(fastPolls);
    // ……但 debug 行数完全一致：等待与预算只在状态变化处记录。
    expect(sessionDebugCount(fast.lines)).toBe(sessionDebugCount(slow.lines));
    expect(sessionDebugCount(fast.lines)).toBeGreaterThan(0);
  });
});
