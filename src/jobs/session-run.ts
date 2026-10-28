// 所有 job 共用的会话执行器：激活闸门、按消息 id 等待回答、只纠正一轮、预算上限与失败映射，
// 各 job handler 提供自己的 prompt、schema 与工作目录，其余机制都在这里统一。
import type { StoreDatabase } from "../store/migrations.ts";
import type { z } from "zod";
import type { Logger } from "../log.ts";
import { parseContract } from "../output/parse.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/jobEvents.ts";
import { budgetDay, budgetSummary, recordBudgetUsage } from "../store/budget.ts";

export interface ContractSessionDeps {
  runtime: BotSessionRuntime;
  logger: Logger;
  now?: () => number;
  /** 测试接缝：两次成本检查之间的等待时长。 */
  budgetPollMs?: number;
}

export interface BudgetLimits {
  db: StoreDatabase;
  /** 本会话所属的任务类型；消耗记在这个类型下。 */
  kind: string;
  /** 单个会话消耗超过这个值就中止。 */
  perJobUsd: number;
  /** 当日总额达到这个值后拒绝新建会话。 */
  dailyUsd: number;
  /** 配套的 token 上限，用于不上报成本的 provider。 */
  perJobTokens: number;
  dailyTokens: number;
}

/** 把配置的上限映射成执行器要的 budget 结构，绑定某一任务类型。 */
export function budgetLimits(
  db: StoreDatabase,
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
  /** 被突破的是哪一道上限，好让说明写得具体。 */
  tripped: "usd" | "tokens";
}

export interface ContractSessionFailure {
  /** 该失败映射到的 job outcome：会话超时值得重试，其余不值得。 */
  status: "failed" | "expired";
  reason: string;
  sessionId?: string;
}

/** agent 会话没给出可用回答时抛出；携带它对应的 job outcome。 */
export class ContractSessionError extends Error {
  readonly status: "failed" | "expired";
  readonly reason: string;
  readonly sessionId: string | undefined;
  /** 只在预算中止时设置，好让调用方解释发生了什么。 */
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
  db: StoreDatabase;
  jobId: string;
  title: string;
  agent: string;
  /** 会话的工作目录：scratch 目录或隔离的 git worktree。 */
  directory: string;
  metadata: Record<string, unknown>;
  model?: ModelRef;
  timeoutMs: number;
  prompt: string;
  /** 第一次回答不符合契约时，用于唯一一轮纠正的 prompt。 */
  retryPrompt: (errors: string[]) => string;
  schema: z.ZodType<T>;
  /** 设置后会话就在消耗上限下运行，并把成本记账。 */
  budget?: BudgetLimits;
}

/** 本次会话的累计消耗；provider 不上报时为 null。 */
export type SessionCost = { usd: number; tokens: number } | null;

export interface ContractSessionResult<T> {
  value: T;
  sessionId: string;
  /** 会话累计成本与 token 数 —— 一次查询，避免每个发布点各查一遍。 */
  cost: SessionCost;
}

const DEFAULT_BUDGET_POLL_MS = 5000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 运行一个必须以 JSON 契约作答的 agent 会话，内置每个 job 都需要、且不能出错的机制：
 *
 * - 首个 prompt 之前的**激活闸门**，确保 guard hooks 已注册
 *   （docs/research §C15/C16）——拿不到就关闭失败，而不是无 guard 地发 prompt；
 * - 等待 assistant 文本按**消息 id**，因为 durable 的文本事件可能晚于会话自报 idle（M2 发现）；
 * - 只纠正**一轮**，再不合格就关闭失败；
 * - **预算上限**（design §9.5）：会话还不存在时先查当日总额；运行中的会话一旦超过单 job 允许的消耗就被打断；
 * - 失败都带上它对应的 job outcome，调用方不必再自行推导。
 */
export async function runContractSession<T>(
  deps: ContractSessionDeps,
  input: ContractSessionInput<T>,
): Promise<ContractSessionResult<T>> {
  const now = deps.now ?? Date.now;
  // 最多每五秒采样一次，但采样窗口与会话自身的超时成正比，短预算的会话也能被检查到
  //（测试，以及截止时间紧的廉价 job）。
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

  const readCost = () => deps.runtime.cost(sessionId).catch((): SessionCost => null);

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
     * 会话干活期间盯着它花了多少：单个 job 一旦超限，轮询这一支立即返回；否则一直挂起，
     * 让竞速只能由等待来决出胜负。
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
      deps.logger.warn("会话：回答不符合契约，再问一次", {
        jobId: input.jobId,
        errors: parsed.errors,
      });
      const previous = deps.runtime.lastAssistantMessageId(sessionId);
      const retryText = input.retryPrompt(parsed.errors);
      await deps.runtime.prompt(sessionId, retryText);
      // 纠正轮的等待上限压到 5 分钟（且不超过原超时）。
      await waitForAnswer(Math.min(input.timeoutMs, 5 * 60 * 1000), "retry");
      parsed = parseContract((await deps.runtime.waitForAssistantText(sessionId, { since: previous })) ?? "", input.schema);
      if (!parsed.ok) {
        throw new ContractSessionError(
          { status: "failed", reason: "invalid-output", sessionId },
          `answer stayed invalid: ${parsed.errors.slice(0, 3).join("; ")}`,
        );
      }
    }

    return { value: parsed.value!, sessionId, cost: await readCost() };
  } finally {
    // 成败都记账：超时或被中止的会话同样花掉了钱（design §9.5）。
    if (input.budget) {
      const cost = await deps.runtime.cost(sessionId).catch((): SessionCost => null);
      const usd = cost?.usd ?? 0;
      const tokens = cost?.tokens ?? 0;
      recordBudgetUsage(input.budget.db, {
        day: budgetDay(now()),
        kind: input.budget.kind,
        runs: 1,
        tokens,
        usd,
      });
    }
  }
}
