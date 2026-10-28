import { issueBodyHash, readyKey, reviewKey, triageKey } from "../business-keys.ts";
import type { Config } from "../config.ts";
import { KIND_PRIORITY } from "../store/jobs.ts";

/**
 * 纯路由：一条 webhook 事件 + 动作 → 任务种类与幂等键，或一个 `none` 与理由（design §6）。
 * 无 I/O、无副作用，所有过滤分支都必须给出可落库的 reason。
 */

/** 路由的输入：事件、动作、原始 payload 与配置。 */
export interface RouteRequest {
  event: string;
  action: string | null;
  payload: Record<string, unknown>;
  config: Config;
}

/** 路由结果：要么一个可入队的任务，要么 `kind:"none"` 加理由（会落成 outcome:"ignored"）。 */
export type RouteResult =
  | {
      kind: "review" | "triage" | "ready";
      repo: string;
      targetNumber: number;
      headSha: string | null;
      dedupeKey: string;
      priority: number;
      reason: string;
    }
  | { kind: "none"; reason: string };

const REVIEW_ACTIONS = new Set(["opened", "ready_for_review", "reopened", "synchronize"]);
const TRIAGE_ACTIONS = new Set(["opened", "reopened", "edited"]);

function repoOf(payload: Record<string, unknown>): string | null {
  const repo = (payload.repository as Record<string, any> | undefined)?.full_name;
  return typeof repo === "string" && repo.length > 0 ? repo : null;
}

function isBotSender(payload: Record<string, unknown>): boolean {
  return (payload.sender as Record<string, any> | undefined)?.type === "Bot";
}

interface PullFacts {
  number: number;
  headSha: string;
  draft: boolean;
  fromFork: boolean;
  changedFiles: number | null;
  changedLines: number | null;
}

function readPullFacts(payload: Record<string, unknown>, repo: string): PullFacts | null {
  const pull = payload.pull_request as Record<string, any> | undefined;
  if (!pull || typeof pull.number !== "number") return null;
  const headSha = pull.head?.sha;
  if (typeof headSha !== "string" || headSha.length === 0) return null;

  const headRepo = pull.head?.repo?.full_name;
  // fork 被删后 head.repo 为 null；没有显式的 fork 豁免，就按不可信处理。
  const fromFork = typeof headRepo !== "string" || headRepo !== repo;
  const additions = typeof pull.additions === "number" ? pull.additions : null;
  const deletions = typeof pull.deletions === "number" ? pull.deletions : null;

  return {
    number: pull.number,
    headSha,
    draft: pull.draft === true,
    fromFork,
    changedFiles: typeof pull.changed_files === "number" ? pull.changed_files : null,
    changedLines: additions !== null && deletions !== null ? additions + deletions : null,
  };
}

interface IssueFacts {
  number: number;
  isPullRequest: boolean;
  authorAssociation: string;
  bodyHash: string;
}

function readIssueFacts(payload: Record<string, unknown>): IssueFacts | null {
  const issue = payload.issue as Record<string, any> | undefined;
  if (!issue || typeof issue.number !== "number") return null;
  return {
    number: issue.number,
    // "每个 PR 都是 issue"：没有这道检查，PR 会被当成 issue 送去 triage。
    isPullRequest: issue.pull_request !== undefined && issue.pull_request !== null,
    authorAssociation: typeof issue.author_association === "string" ? issue.author_association : "NONE",
    bodyHash: issueBodyHash(String(issue.title ?? ""), String(issue.body ?? "")),
  };
}

function routeReview(payload: Record<string, unknown>, action: string, repo: string, config: Config): RouteResult {
  const repoConfig = config.repos[repo];
  if (!repoConfig || !repoConfig.review.enabled) {
    return { kind: "none", reason: repoConfig ? "review-disabled" : `repo-not-configured:${repo}` };
  }
  if (!REVIEW_ACTIONS.has(action)) return { kind: "none", reason: `action-not-handled:${action}` };

  const facts = readPullFacts(payload, repo);
  if (!facts) return { kind: "none", reason: "no-pull-request-facts" };
  if (facts.draft) return { kind: "none", reason: "draft" };
  if (facts.fromFork && !repoConfig.allowForks) return { kind: "none", reason: "fork-not-allowed" };
  if (facts.changedFiles !== null && facts.changedFiles > repoConfig.review.maxChangedFiles) {
    return { kind: "none", reason: `too-many-files:${facts.changedFiles}` };
  }
  if (facts.changedLines !== null && facts.changedLines > repoConfig.review.maxDiffLines) {
    return { kind: "none", reason: `diff-too-large:${facts.changedLines}` };
  }

  return {
    kind: "review",
    repo,
    targetNumber: facts.number,
    headSha: facts.headSha,
    // 幂等模型的第二层：同一 (repo, PR, head sha) 只评审一次——design §9.2。
    dedupeKey: reviewKey(repo, facts.number, facts.headSha),
    priority: KIND_PRIORITY.review ?? 20,
    reason: action,
  };
}

/**
 * `ready` 标签是维护者对"可以开工"的授权（design §8.1）。是谁打的标签由作业内部对照仓库真实权限来核——
 * webhook payload 只点名打标签者，不说他持有什么权限，而 payload 字段本就是攻击者可控的。
 */
function routeReady(payload: Record<string, unknown>, action: string, repo: string, config: Config): RouteResult | null {
  if (action !== "labeled") return null;

  const repoConfig = config.repos[repo];
  if (!repoConfig) return { kind: "none", reason: `repo-not-configured:${repo}` };

  const label = (payload.label as Record<string, any> | undefined)?.name;
  if (typeof label !== "string" || label !== repoConfig.ready.label) {
    return { kind: "none", reason: `label-not-ready:${label ?? "none"}` };
  }

  const issue = payload.issue as Record<string, any> | undefined;
  if (!issue || typeof issue.number !== "number") return { kind: "none", reason: "no-issue-facts" };
  if (issue.pull_request !== undefined && issue.pull_request !== null) {
    return { kind: "none", reason: "issue-is-pull-request" };
  }

  return {
    kind: "ready",
    repo,
    targetNumber: issue.number,
    headSha: null,
    // hash 变了说明 issue 已改：先前的授权不再描述这段文本，重新打标签就该产出新的一件工作。
    dedupeKey: readyKey(repo, issue.number, issueBodyHash(String(issue.title ?? ""), String(issue.body ?? ""))),
    priority: KIND_PRIORITY.ready ?? 30,
    reason: `labeled:${repoConfig.ready.label}`,
  };
}

function routeTriage(payload: Record<string, unknown>, action: string, repo: string, config: Config): RouteResult {
  const repoConfig = config.repos[repo];
  if (!repoConfig || !repoConfig.triage.enabled) {
    return { kind: "none", reason: repoConfig ? "triage-disabled" : `repo-not-configured:${repo}` };
  }
  if (!TRIAGE_ACTIONS.has(action)) return { kind: "none", reason: `action-not-handled:${action}` };

  const facts = readIssueFacts(payload);
  if (!facts) return { kind: "none", reason: "no-issue-facts" };
  if (facts.isPullRequest) return { kind: "none", reason: "issue-is-pull-request" };

  const allowed = repoConfig.triage.allowedAssociations;
  if (allowed.length > 0 && !allowed.includes(facts.authorAssociation)) {
    return { kind: "none", reason: `association-not-allowed:${facts.authorAssociation}` };
  }

  return {
    kind: "triage",
    repo,
    targetNumber: facts.number,
    headSha: null,
    // 正文 hash 让"编辑"成为新工作，而重放的投递仍是重复。
    dedupeKey: triageKey(repo, facts.number, facts.bodyHash),
    priority: KIND_PRIORITY.triage ?? 10,
    reason: action,
  };
}

/**
 * 纯路由决策（design §6）。M2 加入 triage 路径；M3 加入 `ready`（implement/reply）。
 */
export function route(request: RouteRequest): RouteResult {
  const { event, action, payload, config } = request;
  // 先判事件："这个事件我们不处理"比下面任何理由都更有用。
  if (event !== "pull_request" && event !== "issues") {
    return { kind: "none", reason: `event-not-handled:${event || "unknown"}` };
  }
  const repo = repoOf(payload);
  if (!repo) return { kind: "none", reason: "no-repository" };
  if (isBotSender(payload)) return { kind: "none", reason: "sender-is-bot" };
  if (!action) return { kind: "none", reason: "no-action" };

  if (event === "pull_request") return routeReview(payload, action, repo, config);

  const ready = routeReady(payload, action, repo, config);
  return ready ?? routeTriage(payload, action, repo, config);
}
