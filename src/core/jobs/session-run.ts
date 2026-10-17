import type { Database } from "bun:sqlite";
import type { z } from "zod";
import type { Logger } from "../log.ts";
import { parseContract } from "../output/parse.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/db.ts";
import { budgetDay, budgetSummary, recordBudgetUsage } from "../store/budget.ts";

export interface ContractSessionDeps {
  runtime: BotSessionRuntime;
  logger: Logger;
  now?: () => number;
  /** Test seam: how long to wait between cost checks. */
  budgetPollMs?: number;
}

export interface BudgetLimits {
  db: Database;
  /** Task kind this session belongs to; the spend is recorded under it. */
  kind: string;
  /** Stop a single session once it costs more than this. */
  perJobUsd: number;
  /** Refuse to start a session once today's total has reached this. */
  dailyUsd: number;
  /** Companion ceilings in tokens, for providers that do not report cost. */
  perJobTokens: number;
  dailyTokens: number;
}

/** Map the configured ceilings onto the runner's budget shape for one task kind. */
export function budgetLimits(
  db: Database,
  kind: string,
  limits: { perJobUsd: number; dailyUsd: number; perJobTokens: number; dailyTokens: number },
): BudgetLimits {
  return {
    db,
    kind,
    perJobUsd: limits.perJobUsd,
    dailyUsd: limits.dailyUsd,
    perJobTokens: limits.perJobTokens,
    dailyTokens: limits.dailyTokens,
  };
}

export interface BudgetSpend {
  usd: number;
  limitUsd: number;
  tokens: number;
  limitTokens: number;
  /** Which ceiling was crossed, so the explanation can be specific. */
  tripped: "usd" | "tokens";
}

export interface ContractSessionFailure {
  /** Job outcome this failure maps to: a session timeout is worth retrying, the rest are not. */
  status: "failed" | "expired";
  reason: string;
  sessionId?: string;
}

/** Raised when an agent session did not deliver a usable answer; carries the job outcome it maps to. */
export class ContractSessionError extends Error {
  readonly status: "failed" | "expired";
  readonly reason: string;
  readonly sessionId: string | undefined;
  /** Set for the budget stops, so callers can explain what happened. */
  readonly spend?: BudgetSpend;

  constructor(failure: ContractSessionFailure & { spend?: BudgetSpend }, message: string) {
    super(message);
    this.name = "ContractSessionError";
    this.status = failure.status;
    this.reason = failure.reason;
    this.sessionId = failure.sessionId;
    this.spend = failure.spend;
  }
}

export interface ContractSessionInput<T> {
  db: Database;
  jobId: string;
  title: string;
  agent: string;
  /** Directory the session works in: a scratch directory or an isolated git worktree. */
  directory: string;
  metadata: Record<string, unknown>;
  model?: ModelRef;
  timeoutMs: number;
  prompt: string;
  /** Prompt for the single corrective round when the first answer misses the contract. */
  retryPrompt: (errors: string[]) => string;
  schema: z.ZodType<T>;
  /** When set, the session runs under the spend ceilings and its cost is recorded. */
  budget?: BudgetLimits;
}

export interface ContractSessionResult<T> {
  value: T;
  sessionId: string;
}

const DEFAULT_BUDGET_POLL_MS = 5000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run one agent session that must answer with a JSON contract, with the machinery every job needs
 * and the details it must not get wrong:
 *
 * - the **activation gate** before the first prompt, so the guard hooks are registered
 *   (docs/research §C15/C16) — failing closed instead of prompting unguarded;
 * - assistant text is awaited by **message id**, because the durable text event can arrive after
 *   the session reports itself idle (M2 finding);
 * - exactly **one** corrective round, then fail closed;
 * - the **budget ceilings** (design §9.5): today's total is checked before a session exists at all,
 *   and a running session is interrupted as soon as it costs more than one job may;
 * - failures are tagged with the job outcome they map to, so callers never re-derive it.
 */
export async function runContractSession<T>(
  deps: ContractSessionDeps,
  input: ContractSessionInput<T>,
): Promise<ContractSessionResult<T>> {
  const now = deps.now ?? Date.now;
  // Poll at most every five seconds, but keep the sample window proportional to the session's own
  // timeout so a short budget still gets checked (tests, and cheap jobs with tight deadlines).
  const pollMs = deps.budgetPollMs ?? Math.min(DEFAULT_BUDGET_POLL_MS, Math.max(100, Math.floor(input.timeoutMs / 20)));

  if (input.budget) {
    const today = budgetSummary(input.budget.db, budgetDay(now()));
    const usdTripped = today.usd >= input.budget.dailyUsd;
    const tokensTripped = today.tokens >= input.budget.dailyTokens;
    if (usdTripped || tokensTripped) {
      throw new ContractSessionError(
        {
          status: "expired",
          reason: "daily-cap",
          spend: {
            usd: today.usd,
            limitUsd: input.budget.dailyUsd,
            tokens: today.tokens,
            limitTokens: input.budget.dailyTokens,
            tripped: usdTripped ? "usd" : "tokens",
          },
        },
        `today's spend ($${today.usd.toFixed(4)}, ${today.tokens} tokens) has reached the daily limit`,
      );
    }
  }

  const session = await deps.runtime.createSession({
    title: input.title,
    agent: input.agent,
    directory: input.directory,
    metadata: input.metadata,
    model: input.model,
  });
  const sessionId = session.id;
  appendJobEvent(input.db, input.jobId, "session-created", sessionId, now());

  try {
    if (!(await deps.runtime.ensureLocationActive(input.directory))) {
      throw new ContractSessionError(
        { status: "failed", reason: "guard-not-active", sessionId },
        `guard hooks are not active in ${input.directory}`,
      );
    }
    appendJobEvent(input.db, input.jobId, "guard-active", undefined, now());

    await deps.runtime.prompt(sessionId, input.prompt);
    appendJobEvent(input.db, input.jobId, "prompted", undefined, now());

    /**
     * While the session works, keep an eye on what it has spent: the poller resolves as soon as one
     * job exceeds its ceiling, and otherwise stays pending so only the wait can settle the race.
     */
    const waitUnderBudget = async (timeoutMs: number): Promise<"idle" | "timeout" | "budget"> => {
      const waitPromise = deps.runtime
        .wait(sessionId, { timeoutMs })
        .then((result) => (result === "timeout" ? ("timeout" as const) : ("idle" as const)));

      if (!input.budget) return await waitPromise;
      const perJobUsd = input.budget.perJobUsd;
      const perJobTokens = input.budget.perJobTokens;

      let finished = false;
      const budgetBreach = (async (): Promise<"budget"> => {
        while (!finished) {
          await sleep(pollMs);
          if (finished) break;
          const cost = await deps.runtime.cost(sessionId).catch(() => null);
          if (cost && (cost.usd > perJobUsd || cost.tokens > perJobTokens)) return "budget";
        }
        return await new Promise<"budget">(() => {});
      })();

      try {
        const outcome = await Promise.race([waitPromise, budgetBreach]);
        if (outcome === "budget") {
          const cost = await deps.runtime.cost(sessionId).catch(() => null);
          await deps.runtime.interrupt(sessionId);
          const usd = cost?.usd ?? 0;
          const tokens = cost?.tokens ?? 0;
          const tripped: "usd" | "tokens" = usd > perJobUsd ? "usd" : "tokens";
          appendJobEvent(
            input.db,
            input.jobId,
            "budget-exceeded",
            tripped === "usd" ? `$${usd.toFixed(4)} > $${perJobUsd}` : `${tokens} > ${perJobTokens} tokens`,
            now(),
          );
          throw new ContractSessionError(
            {
              status: "expired",
              reason: "budget",
              sessionId,
              spend: { usd, limitUsd: perJobUsd, tokens, limitTokens: perJobTokens, tripped },
            },
            `the session spent more than one job may ($${perJobUsd} / ${perJobTokens} tokens)`,
          );
        }
        return outcome;
      } finally {
        finished = true;
      }
    };

    const waitForAnswer = async (timeoutMs: number, stage: "initial" | "retry") => {
      const outcome = await waitUnderBudget(timeoutMs);
      if (outcome === "timeout") {
        await deps.runtime.interrupt(sessionId);
        throw new ContractSessionError(
          { status: "expired", reason: stage === "retry" ? "session-timeout-retry" : "session-timeout", sessionId },
          `the session timed out (${stage})`,
        );
      }
      appendJobEvent(input.db, input.jobId, "idle", undefined, now());
    };

    await waitForAnswer(input.timeoutMs, "initial");

    let parsed = parseContract((await deps.runtime.waitForAssistantText(sessionId, { since: null })) ?? "", input.schema);
    if (!parsed.ok) {
      deps.logger.warn("answer did not match the contract; asking once more", {
        jobId: input.jobId,
        errors: parsed.errors,
      });
      const previous = deps.runtime.lastAssistantMessageId(sessionId);
      await deps.runtime.prompt(sessionId, input.retryPrompt(parsed.errors));
      await waitForAnswer(Math.min(input.timeoutMs, 5 * 60 * 1000), "retry");
      parsed = parseContract((await deps.runtime.waitForAssistantText(sessionId, { since: previous })) ?? "", input.schema);
      if (!parsed.ok) {
        throw new ContractSessionError(
          { status: "failed", reason: "invalid-output", sessionId },
          `answer stayed invalid: ${parsed.errors.slice(0, 3).join("; ")}`,
        );
      }
    }

    return { value: parsed.value!, sessionId };
  } finally {
    if (input.budget) {
      const cost = await deps.runtime.cost(sessionId).catch(() => null);
      recordBudgetUsage(input.budget.db, {
        day: budgetDay(now()),
        kind: input.budget.kind,
        runs: 1,
        tokens: cost?.tokens ?? 0,
        usd: cost?.usd ?? 0,
      });
    }
  }
}
