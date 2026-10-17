// 把本地成果发布到 GitHub：ack 评论、无代码结果的通知、推 branch 并开草稿 PR。
// 评论靠 marker 查重、写操作走串行队列；publish 前先查同 branch 是否已有打开的 PR，永不 merge。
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
import { sessionFooter } from "./session-footer.ts";

/** 没有产出代码的结果要发的回复评论（design §7 W3）。 */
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

/** 草稿 PR 的正文：让 reviewer 在读第一行 diff 之前就拿到该知道的事。 */
export function buildPullRequestBody(input: PullRequestBodyInput): string {
  return [
    "🤖 自动实现（草稿，未经人工审阅）",
    "",
    input.summary,
    "",
    `- 关联 issue：#${input.issueNumber} ${input.issueTitle}`,
    `- 分支：\`${input.branch}\`（基于 \`${input.baseRef}\`；${input.commits} 个提交，${input.changedFiles || "无改动统计"}）`,
    `- 测试：${describeTests(input)}`,
    "",
    `_${sessionFooter(input)}_`,
  ].join("\n");
}

export interface PublishDeps {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  logger: Logger;
  /** 推送一条 branch；由宿主提供，路径知识留在 workspace 层。 */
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
 * 把本地成果变成 GitHub 可见输出的一切：ack 评论、无代码结果的通知、草稿 PR。发布是实现流程里
 * 本插件唯一代写 GitHub 的地方（design §5.4），且永不 merge。
 */
export interface Publisher {
  /** 告知报告者已开工。返回是否真的发出了评论。 */
  acknowledge(input: { repo: string; number: number; jobId: string; branch: string; model?: ModelRef }): Promise<boolean>;
  /** 结果背后没有代码时发的 blockers / 拒绝说明评论。 */
  notice(input: { repo: string; number: number; jobId: string; result: WorkResult }): Promise<boolean>;
  /** 推送 branch 并开草稿 PR（只开一次）。 */
  publish(input: PublishImplementationInput): Promise<PublishResult>;
}

function appendMarker(body: string, jobId: string, kind: string): string {
  return `${body}\n\n${commentMarker(jobId, kind)}`;
}

/** 每个 job 只发一条评论；重试的 job 不能堆叠多条说明。 */
async function postCommentOnce(
  deps: PublishDeps,
  input: { repo: string; number: number; jobId: string; body: string; label: string },
): Promise<boolean> {
  if (deps.config.dryRun) {
    deps.logger.info(`写回：dry run，${input.label} 未发送`, { repo: input.repo, number: input.number });
    return false;
  }
  const marker = commentMarker(input.jobId, input.label);
  const existing = await listIssueComments(deps.github, { repo: input.repo, number: input.number });
  if (hasCommentMarker(existing, marker)) {
    deps.logger.debug("写回：评论已存在，跳过发送", {
      repo: input.repo,
      number: input.number,
      jobId: input.jobId,
      label: input.label,
    });
    return false;
  }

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
      if (posted) deps.logger.info("写回：已发送受理评论", { repo: input.repo, issue: input.number });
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
      if (posted) deps.logger.info("写回：已发送结果说明评论", { repo: input.repo, issue: input.number, outcome: input.result.outcome });
      return posted;
    },

    async publish(input) {
      // 一条 branch 只开一个 PR：崩溃后重跑不能开出第二个。
      const existing = await findOpenPullRequest(deps.github, { repo: input.repo, head: input.branch });
      if (existing) {
        deps.logger.debug("写回：branch 已有打开的 PR，跳过推送", {
          repo: input.repo,
          branch: input.branch,
          issue: input.issueNumber,
          pr: existing.number,
        });
        deps.logger.info("写回：该 branch 已有打开的 PR", { repo: input.repo, pr: existing.number });
        return { outcome: "pr-exists", prUrl: existing.htmlUrl };
      }

      if (deps.config.dryRun) {
        deps.logger.info("写回：dry run，未推送 branch、未开 PR", {
          repo: input.repo,
          branch: input.branch,
        });
        return { outcome: "dry-run" };
      }

      deps.logger.debug("写回：开始推送 branch", {
        repo: input.repo,
        branch: input.branch,
        issue: input.issueNumber,
        commits: input.commits,
      });
      const pushed = await deps.push({ repo: input.repo, branch: input.branch });
      deps.logger.debug("写回：branch 已推送", {
        repo: input.repo,
        branch: input.branch,
        pushed: pushed.pushed,
      });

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
      deps.logger.info("写回：已开草稿 PR", { repo: input.repo, pr: pr.number, branch: input.branch });
      return { outcome: "published", prNumber: pr.number, prUrl: pr.htmlUrl };
    },
  };
}
