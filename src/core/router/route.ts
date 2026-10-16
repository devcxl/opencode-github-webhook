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
      kind: "review";
      repo: string;
      targetNumber: number;
      headSha: string;
      dedupeKey: string;
      priority: number;
      reason: string;
    }
  | { kind: "none"; reason: string };

const REVIEW_ACTIONS = new Set(["opened", "ready_for_review", "reopened", "synchronize"]);

interface PullFacts {
  number: number;
  headSha: string;
  draft: boolean;
  fromFork: boolean;
  changedFiles: number | null;
  changedLines: number | null;
  isBot: boolean;
}

function readPullFacts(payload: Record<string, unknown>): PullFacts | null {
  const pull = payload.pull_request as Record<string, any> | undefined;
  const sender = payload.sender as Record<string, any> | undefined;
  if (!pull || typeof pull.number !== "number") return null;
  const headSha = pull.head?.sha;
  if (typeof headSha !== "string" || headSha.length === 0) return null;

  const headRepo = pull.head?.repo?.full_name;
  const baseRepo = (payload.repository as Record<string, any> | undefined)?.full_name;
  // A deleted fork leaves head.repo null; without an explicit fork exemption we treat that as untrusted.
  const fromFork = typeof headRepo !== "string" || headRepo !== baseRepo;

  const additions = typeof pull.additions === "number" ? pull.additions : null;
  const deletions = typeof pull.deletions === "number" ? pull.deletions : null;
  return {
    number: pull.number,
    headSha,
    draft: pull.draft === true,
    fromFork,
    changedFiles: typeof pull.changed_files === "number" ? pull.changed_files : null,
    changedLines: additions !== null && deletions !== null ? additions + deletions : null,
    isBot: sender?.type === "Bot",
  };
}

/**
 * Pure routing decision (design §6). Only the review path is implemented in M1; other kinds are
 * added by M2 (triage) and M3 (implement/reply) without changing the shape of this function.
 */
export function route(request: RouteRequest): RouteResult {
  const { event, action, payload, config } = request;

  if (event !== "pull_request") return { kind: "none", reason: `event-not-handled:${event || "unknown"}` };

  const facts = readPullFacts(payload);
  if (!facts) return { kind: "none", reason: "no-pull-request-facts" };

  const repo = (payload.repository as Record<string, any> | undefined)?.full_name;
  if (typeof repo !== "string" || repo.length === 0) return { kind: "none", reason: "no-repository" };
  const repoConfig = config.repos[repo];
  if (!repoConfig) return { kind: "none", reason: `repo-not-configured:${repo}` };
  if (!repoConfig.review.enabled) return { kind: "none", reason: "review-disabled" };
  if (!action || !REVIEW_ACTIONS.has(action)) return { kind: "none", reason: `action-not-handled:${action ?? "none"}` };
  if (facts.isBot) return { kind: "none", reason: "sender-is-bot" };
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
