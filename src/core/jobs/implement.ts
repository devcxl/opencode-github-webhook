import type { Database } from "bun:sqlite";
import type { Config } from "../config.ts";
import type { GitHubClient } from "../github/client.ts";
import type { IssueInfo } from "../github/issues.ts";
import type { WriteQueue } from "../github/writeQueue.ts";
import type { Logger } from "../log.ts";
import { implementResult, type ImplementResult } from "../output/schema.ts";
import { implementPermissions } from "../policy/permissions.ts";
import { buildImplementPrompt, IMPLEMENT_RETRY_PROMPT } from "../prompt/implement.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/db.ts";
import type { Job } from "../store/jobs.ts";
import { commitWorktreeChanges, inspectWorktree } from "../workspace/branch.ts";
import type { BaseWorkspace } from "../workspace/provision.ts";
import type { TestRunResult } from "../workspace/test-run.ts";
import { handleBudgetStop } from "./budget-notice.ts";
import type { Publisher } from "./publish.ts";
import { ContractSessionError, runContractSession } from "./session-run.ts";
import type { JobOutcome } from "./types.ts";

export interface ImplementDeps {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  runtime: BotSessionRuntime;
  /** A worktree at the base tip, with a fresh branch for this issue. */
  provisionBase: (request: {
    repo: string;
    baseRef: string;
    jobId: string;
    createBranch: string;
  }) => Promise<BaseWorkspace>;
  removeWorkspace: (workspace: BaseWorkspace, logger: Logger) => Promise<void>;
  /** Runs the repository's configured test command; the host supplies the scrubbed environment. */
  runTests: (input: { command: string; cwd: string }) => Promise<TestRunResult>;
  /** Everything this flow says to GitHub: acknowledgement, notice, draft pull request. */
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

/** Our branch namespace: work the tool creates never looks like a human's branch. */
export function implementBranchName(issueNumber: number): string {
  return `gh-bot/issue-${issueNumber}`;
}

/**
 * W3 — implement an authorised issue in an isolated worktree (design §7).
 *
 * Division of labour (ADR 0002): the agent edits and commits; the tool decides what is true about
 * the result — how many commits exist, whether the configured test command passes — and (in #16)
 * pushes and opens the draft pull request. Nothing here talks to GitHub.
 */
export async function runImplement(deps: ImplementDeps, request: ImplementRequest): Promise<JobOutcome> {
  const { job, db, logger, issue, baseRef, phase } = request;
  const now = deps.now ?? Date.now;
  const repoConfig = deps.config.repos[job.repo];
  const branch = implementBranchName(issue.number);

  // Say we started before doing anything expensive: the reporter sees progress, and a crash after
  // this point is visible rather than silent.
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
          permissions: implementPermissions(),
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
          budget: {
            db,
            kind: "ready",
            perJobUsd: deps.config.limits.perJobUsd,
            dailyUsd: deps.config.limits.dailyUsd,
            perJobTokens: deps.config.limits.perJobTokens,
            dailyTokens: deps.config.limits.dailyTokens,
          },
        },
      );
      result = run.value;
      sessionId = run.sessionId;
    } catch (error) {
      if (!(error instanceof ContractSessionError)) throw error;
      const noticed = await handleBudgetStop(
        { github: deps.github, writes: deps.writes, logger, dryRun: deps.config.dryRun },
        { error, repo: job.repo, number: issue.number, jobId: job.id, kind: "ready" },
      );
      if (noticed) phase("budget-notice");
      return { status: error.status, reason: error.reason, sessionId: error.sessionId, worktree: workspace.path, branch };
    }

    phase("agent-outcome", result.outcome);

    if (result.outcome !== "implemented") {
      // Nothing to validate, nothing to publish: the blockers travel through the comment path (#16).
      const state = await inspectWorktree({ path: workspace.path, baseSha: workspace.baseSha, logger });
      phase(
        "no-deliverable",
        `outcome=${result.outcome} commits=${state.commits.length}${state.commits.length > 0 ? " (待发布的提交被丢弃，分支未推送)" : ""}`,
      );
      const posted = await deps.publisher.notice({ repo: job.repo, number: issue.number, jobId: job.id, result });
      if (posted) phase("notice-posted", result.outcome);
      return { status: "succeeded", reason: result.outcome, sessionId, worktree: workspace.path, branch };
    }

    // The prompt asks the agent to commit; if it forgot, throwing the work away is the worst outcome.
    if (await commitWorktreeChanges({ path: workspace.path, message: `Fix #${issue.number}: commit work left by the agent`, logger })) {
      phase("committed-leftovers");
    }
    const state = await inspectWorktree({ path: workspace.path, baseSha: workspace.baseSha, logger });
    phase("branch-state", `${state.commits.length} commits, ${state.changedFilesSummary || "no diff"}`);

    if (state.commits.length === 0) {
      return { status: "failed", reason: "no-commits", sessionId, worktree: workspace.path, branch };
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
      return { status: "skipped", reason: "dry-run", sessionId, worktree: workspace.path, branch };
    }

    if (tests && tests.exitCode !== 0) {
      // A red test command is a real result, not a deliverable: fail closed and keep the branch
      // recorded so a human can inspect it. Publishing is #16's decision to make.
      logger.warn("the configured test command did not pass", { ...summary, output: tests.outputTail.slice(-500) });
      return {
        status: "failed",
        reason: tests.timedOut ? "tests-timeout" : "tests-failed",
        sessionId,
        worktree: workspace.path,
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
      worktree: workspace.path,
      branch,
    };
  } finally {
    await deps.removeWorkspace(workspace, logger).catch((error: unknown) => {
      logger.warn("workspace cleanup failed", { path: workspace.path, error });
    });
  }
}
