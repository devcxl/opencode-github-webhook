import type { Config } from "../config.ts";
import type { GitHubClient } from "../github/client.ts";
import {
  commentMarker,
  createIssueComment,
  hasCommentMarker,
  listIssueComments,
} from "../github/issues.ts";
import { createDraftPullRequest, findOpenPullRequest } from "../github/pulls.ts";
import type { WriteQueue } from "../github/writeQueue.ts";
import type { Logger } from "../log.ts";
import type { WorkResult } from "../output/schema.ts";
import type { ModelRef } from "../session/runtime.ts";
import type { PushBranchResult } from "../workspace/push.ts";
import type { TestRunResult } from "../workspace/test-run.ts";

/** The reply to post for a result that produced no code (design §7 W3). */
export function buildReplyComment(result: WorkResult): string {
  const header =
    result.outcome === "answered"
      ? "🤖 自动答复（未经人工审阅）"
      : result.outcome === "needs_info"
        ? "🤖 这个问题还需要补充信息"
        : "🤖 未处理";

  const body: string[] = [header, ""];
  if (result.outcome === "answered") {
    body.push(result.answer ?? result.summary);
  } else if (result.outcome === "needs_info") {
    body.push(result.summary, "");
    body.push(...result.blockers.map((blocker) => `- ${blocker}`));
  } else {
    body.push(result.summary);
  }
  return body.join("\n");
}

export interface PullRequestBodyInput {
  issueNumber: number;
  issueTitle: string;
  branch: string;
  baseRef: string;
  summary: string;
  commits: number;
  changedFiles: string;
  testCommand?: string;
  tests: TestRunResult | null;
  sessionId: string;
  model?: ModelRef;
  cost?: { usd: number; tokens: number } | null;
}

function describeTests(input: PullRequestBodyInput): string {
  if (!input.testCommand) return "未配置测试命令";
  if (!input.tests) return `\`${input.testCommand}\` → 未执行`;
  const seconds = (input.tests.durationMs / 1000).toFixed(1);
  if (input.tests.timedOut) return `\`${input.testCommand}\` → **超时**（>${seconds}s）`;
  const verdict = input.tests.exitCode === 0 ? "通过" : "**失败**";
  return `\`${input.testCommand}\` → ${verdict}（exit ${input.tests.exitCode}，${seconds}s）`;
}

/** The draft pull request body: what a reviewer needs before reading a single diff line. */
export function buildPullRequestBody(input: PullRequestBodyInput): string {
  const footer: string[] = [];
  if (input.model) footer.push(`模型 ${input.model.providerID}/${input.model.id}`);
  if (input.cost) {
    footer.push(input.cost.usd > 0 ? `成本 $${input.cost.usd.toFixed(4)}（${input.cost.tokens} tokens）` : `${input.cost.tokens} tokens`);
  }
  footer.push(`会话 ${input.sessionId}`);

  return [
    "🤖 自动实现（草稿，未经人工审阅）",
    "",
    input.summary,
    "",
    `- 关联 issue：#${input.issueNumber} ${input.issueTitle}`,
    `- 分支：\`${input.branch}\`（基于 \`${input.baseRef}\`；${input.commits} 个提交，${input.changedFiles || "无改动统计"}）`,
    `- 测试：${describeTests(input)}`,
    "",
    `_${footer.join(" · ")}_`,
  ].join("\n");
}

export interface PublishDeps {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  logger: Logger;
  /** Publishes one branch; supplied by the host so the path knowledge stays in the workspace layer. */
  push: (input: { repo: string; branch: string }) => Promise<PushBranchResult>;
}

export interface PublishImplementationInput extends Omit<PullRequestBodyInput, "issueTitle"> {
  jobId: string;
  repo: string;
  issueTitle: string;
}

export type PublishResult =
  | { outcome: "published"; prNumber: number; prUrl: string }
  | { outcome: "pr-exists"; prUrl: string }
  | { outcome: "dry-run" };

/**
 * Everything that turns local work into GitHub-visible output: the acknowledgement, the notice for
 * a result that produced no code, and the draft pull request. Publishing is the only place where
 * this plugin writes to GitHub on behalf of an implementation (design §5.4), and it never merges.
 */
export interface Publisher {
  /** Tell the reporter that work started. Returns whether a comment was posted. */
  acknowledge(input: { repo: string; number: number; jobId: string; branch: string; model?: ModelRef }): Promise<boolean>;
  /** The blockers/refusal comment for a result with no code behind it. */
  notice(input: { repo: string; number: number; jobId: string; result: WorkResult }): Promise<boolean>;
  /** Push the branch and open the draft pull request (once). */
  publish(input: PublishImplementationInput): Promise<PublishResult>;
}

function appendMarker(body: string, jobId: string, kind: string): string {
  return `${body}\n\n${commentMarker(jobId, kind)}`;
}

/** Post a comment once per job; a retried job must not stack explanations. */
async function postCommentOnce(
  deps: PublishDeps,
  input: { repo: string; number: number; jobId: string; body: string; label: string },
): Promise<boolean> {
  if (deps.config.dryRun) {
    deps.logger.info(`dry run: ${input.label} not posted`, { repo: input.repo, number: input.number });
    return false;
  }
  const marker = commentMarker(input.jobId, input.label);
  const existing = await listIssueComments(deps.github, { repo: input.repo, number: input.number });
  if (hasCommentMarker(existing, marker)) return false;

  await deps.writes.run(`${input.label}:${input.repo}#${input.number}`, () =>
    createIssueComment(deps.github, {
      repo: input.repo,
      number: input.number,
      body: appendMarker(input.body, input.jobId, input.label),
    }),
  );
  return true;
}

export function createPublisher(deps: PublishDeps): Publisher {
  return {
    async acknowledge(input) {
      const body = [
        "🤖 已受理：开始在这个 issue 上工作。",
        "",
        `- 分支：\`${input.branch}\`（完成后会推送并开一个**草稿** PR）`,
        input.model ? `- 模型：${input.model.providerID}/${input.model.id}` : "",
        "- 如果信息不足，我会在这里列出缺什么；不会自动合并任何东西",
      ]
        .filter(Boolean)
        .join("\n");
      const posted = await postCommentOnce(deps, { ...input, body, label: "ack" });
      if (posted) deps.logger.info("posted the acknowledgement comment", { repo: input.repo, issue: input.number });
      return posted;
    },

    async notice(input) {
      const posted = await postCommentOnce(deps, {
        repo: input.repo,
        number: input.number,
        jobId: input.jobId,
        body: buildReplyComment(input.result),
        label: "notice",
      });
      if (posted) deps.logger.info("posted the outcome notice", { repo: input.repo, issue: input.number, outcome: input.result.outcome });
      return posted;
    },

    async publish(input) {
      // One pull request per branch: a re-run after a crash must not open a second one.
      const existing = await findOpenPullRequest(deps.github, { repo: input.repo, head: input.branch });
      if (existing) {
        deps.logger.info("a pull request from this branch is already open", { repo: input.repo, pr: existing.number });
        return { outcome: "pr-exists", prUrl: existing.htmlUrl };
      }

      if (deps.config.dryRun) {
        deps.logger.info("dry run: branch not pushed and no pull request opened", {
          repo: input.repo,
          branch: input.branch,
        });
        return { outcome: "dry-run" };
      }

      await deps.push({ repo: input.repo, branch: input.branch });

      const body = buildPullRequestBody(input);
      const pr = await deps.writes.run(`pull-request:${input.repo}:${input.branch}`, () =>
        createDraftPullRequest(deps.github, {
          repo: input.repo,
          title: `#${input.issueNumber} ${input.issueTitle}`,
          head: input.branch,
          base: input.baseRef,
          body,
        }),
      );
      deps.logger.info("opened a draft pull request", { repo: input.repo, pr: pr.number, branch: input.branch });
      return { outcome: "published", prNumber: pr.number, prUrl: pr.htmlUrl };
    },
  };
}
