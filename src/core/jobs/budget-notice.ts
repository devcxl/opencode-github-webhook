// 预算中止的对外说明：生成说明文案、幂等地把评论发到 issue/PR 上，并把契约失败映射成 job outcome。
// 由 review / triage / ready / implement 各路径共用，本身不跑任何流水线。
import type { Database } from "bun:sqlite";
import type { GitHubClient } from "../github/client.ts";
import { commentMarker, createIssueComment, hasCommentMarker, listIssueComments } from "../github/issues.ts";
import type { WriteQueue } from "../github/writeQueue.ts";
import type { Logger } from "../log.ts";
import { spentToday } from "../store/budget.ts";
import { ContractSessionError } from "./session-run.ts";
import type { JobOutcome } from "./types.ts";

export interface BudgetNoticeSpend {
  usd: number;
  limitUsd: number;
  tokens: number;
  limitTokens: number;
  tripped: "usd" | "tokens";
}

export interface BudgetNoticeInput {
  reason: "budget" | "daily-cap";
  /** 任务类型，让读者知道停的是哪条流水线。 */
  kind: string;
  /** 单个会话被中止时的消耗，以及被突破的那道上限。 */
  spend?: BudgetNoticeSpend;
  /** 每日上限拒绝任务时的当日消耗。 */
  daily?: BudgetNoticeSpend;
}

function describe(spend: BudgetNoticeSpend | undefined): string {
  if (!spend) return "(数额未知)";
  return spend.tripped === "tokens"
    ? `${spend.tokens} tokens（上限 ${spend.limitTokens} tokens）`
    : `$${spend.usd.toFixed(4)}（上限 $${spend.limitUsd.toFixed(4)}）`;
}

/** 在人会去看的地方解释一次预算中止（design §9.5）。 */
export function buildBudgetNotice(input: BudgetNoticeInput): string {
  if (input.reason === "budget") {
    return [
      "⏸ 自动中止：这次会话的消耗超过了单任务上限。",
      "",
      `- 已消耗 ${describe(input.spend)}`,
      `- 任务类型：\`${input.kind}\`；会话已被中断，没有产生任何写操作`,
      "- 需要继续的话：调高 `limits.perJobUsd` / `limits.perJobTokens` 后重新打 `ready` 标签（或等对账补上）",
    ].join("\n");
  }

  return [
    "⏸ 暂缓：今天的自动任务消耗已达到上限，这次没有开始。",
    "",
    `- 今日已消耗 ${describe(input.daily)}`,
    `- 任务类型：\`${input.kind}\``,
    "- 需要继续的话：调高 `limits.dailyUsd` / `limits.dailyTokens`（UTC 次日上限自然重置）",
  ].join("\n");
}

/**
 * 每个 job 只发一次说明。和其它所有评论一样靠 marker 实现幂等，重试的 job 不会堆叠多条解释。
 */
export async function publishBudgetNotice(
  deps: { github: GitHubClient; writes: WriteQueue; logger: Logger; dryRun: boolean },
  input: BudgetNoticeInput & { repo: string; number: number; jobId: string },
): Promise<boolean> {
  if (deps.dryRun) {
    deps.logger.info("预算：dry run，中止说明评论未发送", {
      repo: input.repo,
      number: input.number,
      reason: input.reason,
    });
    return false;
  }

  const marker = commentMarker(input.jobId);
  const existing = await listIssueComments(deps.github, { repo: input.repo, number: input.number });
  if (hasCommentMarker(existing, marker)) {
    deps.logger.debug("预算：中止说明已存在，跳过发送", {
      repo: input.repo,
      number: input.number,
      jobId: input.jobId,
      reason: input.reason,
    });
    return false;
  }

  await deps.writes.run(`budget-notice:${input.repo}#${input.number}`, () =>
    createIssueComment(deps.github, {
      repo: input.repo,
      number: input.number,
      body: `${buildBudgetNotice(input)}\n\n${marker}`,
    }),
  );
  return true;
}

/**
 * 四条跑会话的路径都在回答同一个问题：这是不是一次预算中止，需不需要通知人？判断收在一处，
 * 各路径的措辞与 marker 查重才不会各自漂移。
 */
export async function handleBudgetStop(
  deps: { github: GitHubClient; writes: WriteQueue; logger: Logger; dryRun: boolean },
  input: { error: unknown; repo: string; number: number; jobId: string; kind: string },
): Promise<boolean> {
  if (!(input.error instanceof ContractSessionError)) return false;
  const { reason, spend } = input.error;
  if (reason !== "budget" && reason !== "daily-cap") return false;

  deps.logger.debug("预算：判定为预算中止", {
    repo: input.repo,
    number: input.number,
    jobId: input.jobId,
    kind: input.kind,
    reason,
    ...(spend
      ? {
          tripped: spend.tripped,
          usd: spend.usd,
          limitUsd: spend.limitUsd,
          tokens: spend.tokens,
          limitTokens: spend.limitTokens,
        }
      : {}),
  });

  await publishBudgetNotice(deps, {
    repo: input.repo,
    number: input.number,
    jobId: input.jobId,
    kind: input.kind,
    reason,
    ...(reason === "budget" ? { spend } : { daily: spend }),
  });
  return true;
}

/**
 * 会话未通过契约的路径共用的收尾：非契约失败原样抛出；是预算中止就发说明评论；把失败映射成
 * job outcome 只做一次（此前五条路径都手写一遍）。
 */
export async function handleContractFailure(
  deps: { github: GitHubClient; writes: WriteQueue; logger: Logger; dryRun: boolean },
  error: unknown,
  input: {
    repo: string;
    number: number;
    jobId: string;
    kind: string;
    directory?: string;
    branch?: string;
    phase: (kind: string, detail?: string) => void;
  },
): Promise<JobOutcome> {
  if (!(error instanceof ContractSessionError)) throw error;
  const noticed = await handleBudgetStop(deps, {
    error,
    repo: input.repo,
    number: input.number,
    jobId: input.jobId,
    kind: input.kind,
  });
  if (noticed) input.phase("budget-notice");
  deps.logger.debug("预算：契约失败映射为作业结果", {
    repo: input.repo,
    number: input.number,
    jobId: input.jobId,
    kind: input.kind,
    status: error.status,
    reason: error.reason,
    noticed,
  });
  return {
    status: error.status,
    reason: error.reason,
    sessionId: error.sessionId,
    ...(input.directory === undefined ? {} : { directory: input.directory }),
    ...(input.branch === undefined ? {} : { branch: input.branch }),
  };
}

/**
 * 当日额度已经用完时，在准备任何东西之前就拒绝开工，并在人会看到的地方说明，
 * 免得仓库那边不知道为什么不跑了。
 */
export async function precheckDailyCap(
  deps: { github: GitHubClient; writes: WriteQueue; logger: Logger; dryRun: boolean },
  input: {
    db: Database;
    limits: { dailyUsd: number; dailyTokens: number };
    now: number;
    repo: string;
    number: number;
    jobId: string;
    kind: string;
    phase: (kind: string, detail?: string) => void;
  },
): Promise<boolean> {
  const spent = spentToday(input.db, input.now);
  deps.logger.debug("预算：每日额度预检", {
    repo: input.repo,
    number: input.number,
    jobId: input.jobId,
    kind: input.kind,
    spentUsd: spent,
    limitUsd: input.limits.dailyUsd,
    exceeded: spent >= input.limits.dailyUsd,
  });
  if (spent < input.limits.dailyUsd) return false;
  await publishBudgetNotice(deps, {
    repo: input.repo,
    number: input.number,
    jobId: input.jobId,
    kind: input.kind,
    reason: "daily-cap",
    daily: {
      usd: spent,
      limitUsd: input.limits.dailyUsd,
      tokens: 0,
      limitTokens: input.limits.dailyTokens,
      tripped: "usd",
    },
  });
  input.phase("budget-notice");
  return true;
}
