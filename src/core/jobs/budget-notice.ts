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
  /** Task kind, so the reader knows which pipeline stopped. */
  kind: string;
  /** What was spent when a single session was cut short, and the ceiling it crossed. */
  spend?: BudgetNoticeSpend;
  /** What was spent today when a daily ceiling refused the work. */
  daily?: BudgetNoticeSpend;
}

function describe(spend: BudgetNoticeSpend | undefined): string {
  if (!spend) return "(数额未知)";
  return spend.tripped === "tokens"
    ? `${spend.tokens} tokens（上限 ${spend.limitTokens} tokens）`
    : `$${spend.usd.toFixed(4)}（上限 $${spend.limitUsd.toFixed(4)}）`;
}

/** Explain a budget stop where a human will look for it (design §9.5). */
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
 * Post the notice once per job. Idempotent by the same marker trick as every other comment, so a
 * retried job does not stack explanations.
 */
export async function publishBudgetNotice(
  deps: { github: GitHubClient; writes: WriteQueue; logger: Logger; dryRun: boolean },
  input: BudgetNoticeInput & { repo: string; number: number; jobId: string },
): Promise<boolean> {
  if (deps.dryRun) {
    deps.logger.info("dry run: budget notice not posted", {
      repo: input.repo,
      number: input.number,
      reason: input.reason,
    });
    return false;
  }

  const marker = commentMarker(input.jobId);
  const existing = await listIssueComments(deps.github, { repo: input.repo, number: input.number });
  if (hasCommentMarker(existing, marker)) return false;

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
 * The four session-running paths all answer the same question: was this a spend stop, and does a
 * human need to be told? Keeping the answer in one place is why the wording and the marker check
 * cannot drift apart between them.
 */
export async function handleBudgetStop(
  deps: { github: GitHubClient; writes: WriteQueue; logger: Logger; dryRun: boolean },
  input: { error: unknown; repo: string; number: number; jobId: string; kind: string },
): Promise<boolean> {
  if (!(input.error instanceof ContractSessionError)) return false;
  const { reason, spend } = input.error;
  if (reason !== "budget" && reason !== "daily-cap") return false;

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
 * The shared ending of a session-running path whose session failed the contract: rethrow anything
 * that is not a contract failure, post the budget notice when this was a spend stop, and map the
 * failure onto the job outcome exactly once (the five paths used to repeat that by hand).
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
  return {
    status: error.status,
    reason: error.reason,
    sessionId: error.sessionId,
    ...(input.directory === undefined ? {} : { directory: input.directory }),
    ...(input.branch === undefined ? {} : { branch: input.branch }),
  };
}

/**
 * Refuse to start work when the day's allowance is already gone — before provisioning anything —
 * and say so where the human looks, so a repository is not left wondering why nothing runs.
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
