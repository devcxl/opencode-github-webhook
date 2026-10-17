// W3 implement 流程：在隔离 worktree 里让 agent 改代码，由工具判定 commit 数与测试结果，
// 再交给 publisher 推 branch、开草稿 PR。这里本身不直接调 GitHub。
import type { Database } from "bun:sqlite";
import type { Config } from "../config.ts";
import type { GitHubClient } from "../github/client.ts";
import type { IssueInfo } from "../github/issues.ts";
import type { WriteQueue } from "../github/writeQueue.ts";
import type { Logger } from "../log.ts";
import { implementResult, type ImplementResult } from "../output/schema.ts";
import { buildImplementPrompt, IMPLEMENT_RETRY_PROMPT } from "../prompt/implement.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import type { Job } from "../store/jobs.ts";
import { commitWorktreeChanges, inspectWorktree } from "../workspace/branch.ts";
import type { BaseWorkspace } from "../workspace/provision.ts";
import type { TestRunResult } from "../workspace/test-run.ts";
import { handleContractFailure } from "./budget-notice.ts";
import type { Publisher } from "./publish.ts";
import { budgetLimits, runContractSession } from "./session-run.ts";
import type { JobOutcome } from "./types.ts";

export interface ImplementDeps {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  runtime: BotSessionRuntime;
  /** 位于 base 顶端的 worktree，带一条为本 issue 新建的 branch。 */
  provisionBase: (request: {
    repo: string;
    baseRef: string;
    jobId: string;
    createBranch: string;
  }) => Promise<BaseWorkspace>;
  removeWorkspace: (workspace: BaseWorkspace, logger: Logger) => Promise<void>;
  /** 运行仓库配置的测试命令；脱敏环境由宿主提供。 */
  runTests: (input: { command: string; cwd: string }) => Promise<TestRunResult>;
  /** 这条流程对 GitHub 说的所有话：ack 评论、结果说明、草稿 PR。 */
  publisher: Publisher;
  model?: ModelRef;
  now?: () => number;
}

export interface ImplementRequest {
  job: Job;
  db: Database;
  logger: Logger;
  issue: IssueInfo;
  baseRef: string;
  phase: (kind: string, detail?: string) => void;
}

/** 本工具的 branch 命名空间：工具建出来的 branch 从外观上就不会像人手的分支。 */
export function implementBranchName(issueNumber: number): string {
  return `gh-bot/issue-${issueNumber}`;
}

/**
 * W3 —— 在隔离 worktree 里实现一个已授权的 issue（design §7）。
 *
 * 分工（ADR 0002）：agent 负责改代码并 commit；关于结果的真相由工具判定——有几个 commit、
 * 配置的测试命令是否通过——之后（见 #16）再推 branch、开草稿 PR。这里不与 GitHub 通信。
 */
export async function runImplement(deps: ImplementDeps, request: ImplementRequest): Promise<JobOutcome> {
  const { job, db, logger, issue, baseRef, phase } = request;
  const now = deps.now ?? Date.now;
  const repoConfig = deps.config.repos[job.repo];
  const branch = implementBranchName(issue.number);

  // 先表个态，再干花钱的活：报 issue 的人能看到进展，这之后的崩溃也是可见的，而不是悄无声息。
  if (repoConfig?.ready.implement.ackComment) {
    const posted = await deps.publisher.acknowledge({
      repo: job.repo,
      number: issue.number,
      jobId: job.id,
      branch,
      ...(deps.model ? { model: deps.model } : {}),
    });
    phase("ack", posted ? "posted" : "not posted");
  }

  const workspace = await deps.provisionBase({ repo: job.repo, baseRef, jobId: job.id, createBranch: branch });
  phase("workspace-ready", `${workspace.path} on ${branch} @ ${workspace.baseSha.slice(0, 7)}`);

  try {
    let result: ImplementResult;
    let sessionId: string;
    try {
      const run = await runContractSession(
        { runtime: deps.runtime, logger, now },
        {
          db,
          jobId: job.id,
          title: `Implement issue #${issue.number} — ${job.repo}`,
          agent: deps.config.agents.implement,
          directory: workspace.path,
          metadata: {
            source: "github-webhook",
            jobId: job.id,
            kind: "ready-implement",
            repo: job.repo,
            number: issue.number,
          },
          ...(deps.model ? { model: deps.model } : {}),
          timeoutMs: deps.config.limits.implementTimeoutMs,
          prompt: buildImplementPrompt({
            repo: job.repo,
            number: issue.number,
            title: issue.title,
            body: issue.body,
            author: issue.authorLogin,
            baseRef,
            branch,
            ...(repoConfig?.testCommand ? { testCommand: repoConfig.testCommand } : {}),
          }),
          retryPrompt: IMPLEMENT_RETRY_PROMPT,
          schema: implementResult,
          budget: budgetLimits(db, "ready", deps.config.limits),
        },
      );
      result = run.value;
      sessionId = run.sessionId;
    } catch (error) {
      return await handleContractFailure(
        { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
        error,
        { repo: job.repo, number: issue.number, jobId: job.id, kind: "ready", directory: workspace.path, branch, phase },
      );
    }

    phase("agent-outcome", result.outcome);

    if (result.outcome !== "implemented") {
      // 既没有可校验的东西，也没有可发布的产物：blockers 走评论路径（#16）。
      const state = await inspectWorktree({ path: workspace.path, baseSha: workspace.baseSha, logger });
      phase(
        "no-deliverable",
        `outcome=${result.outcome} commits=${state.commits.length}${state.commits.length > 0 ? " (待发布的提交被丢弃，分支未推送)" : ""}`,
      );
      const posted = await deps.publisher.notice({ repo: job.repo, number: issue.number, jobId: job.id, result });
      if (posted) phase("notice-posted", result.outcome);
      return { status: "succeeded", reason: result.outcome, sessionId, directory: workspace.path, branch };
    }

    // prompt 里要求 agent 自己 commit；它要是忘了，直接丢弃这些改动才是最坏的结果。
    if (await commitWorktreeChanges({ path: workspace.path, message: `Fix #${issue.number}: commit work left by the agent`, logger })) {
      phase("committed-leftovers");
    }
    const state = await inspectWorktree({ path: workspace.path, baseSha: workspace.baseSha, logger });
    phase("branch-state", `${state.commits.length} commits, ${state.changedFilesSummary || "no diff"}`);

    if (state.commits.length === 0) {
      return { status: "failed", reason: "no-commits", sessionId, directory: workspace.path, branch };
    }

    const testCommand = repoConfig?.testCommand;
    let tests: TestRunResult | null = null;
    if (testCommand) {
      tests = await deps.runTests({ command: testCommand, cwd: workspace.path });
      phase(
        "tests",
        `${testCommand} → exit ${tests.exitCode} in ${tests.durationMs}ms${tests.timedOut ? " (timed out)" : ""}`,
      );
    } else {
      phase("tests", "skipped: no testCommand configured for this repository");
    }

    const summary = {
      repo: job.repo,
      issue: issue.number,
      branch,
      commits: state.commits.length,
      changedFiles: state.changedFilesSummary,
      testCommand: testCommand ?? null,
      testExitCode: tests?.exitCode ?? null,
      testTimedOut: tests?.timedOut ?? false,
    };

    if (deps.config.dryRun) {
      logger.info("dry run: implementation not published", summary);
      phase("dry-run-publish", `${branch}: ${state.commits.length} commits, tests exit ${tests?.exitCode ?? "n/a"}`);
      return { status: "skipped", reason: "dry-run", sessionId, directory: workspace.path, branch };
    }

    if (tests && tests.exitCode !== 0) {
      // 测试命令不通过是一个真实结果，不是可交付物：按失败关闭，并记下 branch 供人工查看。
      // 是否发布由 #16 决定。
      logger.warn("the configured test command did not pass", { ...summary, output: tests.outputTail.slice(-500) });
      return {
        status: "failed",
        reason: tests.timedOut ? "tests-timeout" : "tests-failed",
        sessionId,
        directory: workspace.path,
        branch,
      };
    }

    const cost = await deps.runtime.cost(sessionId).catch(() => null);
    const published = await deps.publisher.publish({
      jobId: job.id,
      repo: job.repo,
      issueNumber: issue.number,
      issueTitle: issue.title,
      branch,
      baseRef,
      summary: result.summary,
      commits: state.commits.length,
      changedFiles: state.changedFilesSummary,
      ...(testCommand ? { testCommand } : {}),
      tests,
      sessionId,
      ...(deps.model ? { model: deps.model } : {}),
      cost,
    });
    logger.info("implementation finished", { ...summary, publish: published.outcome });
    phase("published", `${published.outcome}${"prUrl" in published && published.prUrl ? ` ${published.prUrl}` : ""}`);
    return {
      status: "succeeded",
      reason: published.outcome === "published" ? "published" : published.outcome,
      sessionId,
      directory: workspace.path,
      branch,
    };
  } finally {
    await deps.removeWorkspace(workspace, logger).catch((error: unknown) => {
      logger.warn("workspace cleanup failed", { path: workspace.path, error });
    });
  }
}
