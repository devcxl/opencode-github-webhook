import { createHash } from "node:crypto";
import type { Config } from "../config.ts";
import { KIND_PRIORITY } from "../store/jobs.ts";

export interface RouteRequest {
  event: string;
  action: string | null;
  payload: Record<string, unknown>;
  config: Config;
}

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
  // A deleted fork leaves head.repo null; without an explicit fork exemption we treat that as untrusted.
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

/** Identifies "the same issue content", so an edit produces a new job while a replay does not. */
export function issueBodyHash(title: string, body: string): string {
  return createHash("sha256").update(`${title}\n\n${body}`, "utf8").digest("hex").slice(0, 16);
}

function readIssueFacts(payload: Record<string, unknown>): IssueFacts | null {
  const issue = payload.issue as Record<string, any> | undefined;
  if (!issue || typeof issue.number !== "number") return null;
  return {
    number: issue.number,
    // "Every pull request is an issue": without this check a PR would be triaged as an issue.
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
    // Layer 2 of the idempotency model: one review per (repo, PR, head sha) — design §9.2.
    dedupeKey: `review:${repo}#${facts.number}@${facts.headSha}`,
    priority: KIND_PRIORITY.review ?? 20,
    reason: action,
  };
}

/**
 * The `ready` label is a maintainer's authorisation to work on an issue (design §8.1). Who applied
 * it is checked inside the job against the repository's real permissions — a webhook payload names
 * the labeler but does not say what rights they hold, and payload fields are attacker-controlled.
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
    // A new hash means the issue changed, i.e. the earlier authorisation no longer describes this
    // text and re-labelling should produce a fresh piece of work.
    dedupeKey: `ready:${repo}#${issue.number}@${issueBodyHash(String(issue.title ?? ""), String(issue.body ?? ""))}`,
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
    // The body hash makes an edit a new piece of work while a replayed delivery stays a duplicate.
    dedupeKey: `triage:${repo}#${facts.number}@${facts.bodyHash}`,
    priority: KIND_PRIORITY.triage ?? 10,
    reason: action,
  };
}

/**
 * Pure routing decision (design §6). M2 adds the triage path; M3 adds `ready` (implement/reply).
 */
export function route(request: RouteRequest): RouteResult {
  const { event, action, payload, config } = request;
  // Event first: "we do not handle this event" is the more useful answer than anything below it.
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
