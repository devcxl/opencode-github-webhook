import type { Database } from "bun:sqlite";
import type { Logger } from "../log.ts";
import { parseContract } from "../output/parse.ts";
import { triageResult, type TriageLabel } from "../output/schema.ts";
import { readOnlyPermissions } from "../policy/permissions.ts";
import { buildTriagePrompt, TRIAGE_RETRY_PROMPT } from "../prompt/triage.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/db.ts";
import { getIssueState, upsertIssueState } from "../store/issueState.ts";

/** Default lifetime of a stored classification before it is re-derived. */
export const DEFAULT_REUSE_MS = 24 * 60 * 60 * 1000;

export interface IssueFacts {
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  authorAssociation: string;
  commentCount: number;
  currentLabels: string[];
}

export interface ClassifyDeps {
  runtime: BotSessionRuntime;
  logger: Logger;
  /** Agent that answers the triage contract; the same one the triage job uses. */
  agent: string;
  model?: ModelRef;
  timeoutMs: number;
  now?: () => number;
}

export interface Classification {
  intent: string;
  confidence: number;
  /** Labels the agent proposed, filtered to the allowed set and the confidence bar. */
  acceptedLabels: string[];
  rejectedLabels: string[];
  comment: string | null;
  sessionId?: string;
  /** True when a stored classification was reused instead of asking the model again. */
  reused: boolean;
}

export interface ClassifyInput {
  db: Database;
  jobId: string;
  facts: IssueFacts;
  /** Content identity of the issue; persisted so a later run can reuse this classification. */
  bodyHash: string;
  /** Directory for the text-only session (the caller owns and cleans it up). */
  directory: string;
  /** Labels the agent may propose; an empty list means "no label set configured". */
  allowedLabels: { name: string; description?: string }[];
  minConfidence: number;
  /** Skip the model when a fresh classification for the same body hash is already stored. */
  reuse?: boolean;
  maxAgeMs?: number;
}

export interface ClassificationFailure {
  /** Job outcome this failure maps to: timeouts are retryable, the rest are not. */
  status: "failed" | "expired";
  reason: string;
  sessionId?: string;
}

/** Raised when a classification could not be produced; carries the job outcome it maps to. */
export class ClassificationError extends Error {
  readonly status: "failed" | "expired";
  readonly reason: string;
  readonly sessionId: string | undefined;

  constructor(failure: ClassificationFailure, message: string) {
    super(message);
    this.name = "ClassificationError";
    this.status = failure.status;
    this.reason = failure.reason;
    this.sessionId = failure.sessionId;
  }
}

/** Keep only the labels the agent is allowed to use and that reach the confidence bar. */
export function selectLabels(
  proposed: readonly TriageLabel[],
  allowed: ReadonlySet<string>,
  minConfidence: number,
): { accepted: string[]; rejected: string[] } {
  const accepted: string[] = [];
  const rejected: string[] = [];
  for (const label of proposed) {
    if (!allowed.has(label.name) || label.confidence < minConfidence) rejected.push(label.name);
    else if (!accepted.includes(label.name)) accepted.push(label.name);
  }
  return { accepted, rejected };
}

/**
 * The stored classification for this exact issue content, or null when there is nothing usable:
 * no state yet, a different body (the issue was edited), or too old to trust.
 */
export function storedClassification(
  db: Database,
  input: { repo: string; number: number; bodyHash: string; now?: number; maxAgeMs?: number },
): { intent: string; confidence: number } | null {
  const state = getIssueState(db, input.repo, input.number);
  if (!state || !state.intent || state.bodyHash !== input.bodyHash) return null;
  const age = (input.now ?? Date.now()) - (state.triagedAt ?? 0);
  if (age > (input.maxAgeMs ?? DEFAULT_REUSE_MS)) return null;
  return { intent: state.intent, confidence: state.confidence ?? 0 };
}

/**
 * Ask the classification agent what this issue is, validate the answer against the contract, and
 * persist the result.
 *
 * This is the single place where "understand an issue" happens: the triage job uses it to pick
 * labels, and the `ready` flow uses it to decide between answering and implementing. Keeping one
 * implementation is what stops the two flows from drifting into two different opinions about the
 * same issue.
 */
export async function classifyIssue(deps: ClassifyDeps, input: ClassifyInput): Promise<Classification> {
  const now = deps.now ?? Date.now;
  const { facts } = input;

  if (input.reuse) {
    const stored = storedClassification(input.db, {
      repo: facts.repo,
      number: facts.number,
      bodyHash: input.bodyHash,
      now: now(),
      ...(input.maxAgeMs === undefined ? {} : { maxAgeMs: input.maxAgeMs }),
    });
    if (stored) {
      deps.logger.info("reusing the stored classification", {
        repo: facts.repo,
        issue: facts.number,
        intent: stored.intent,
      });
      return {
        intent: stored.intent,
        confidence: stored.confidence,
        acceptedLabels: [],
        rejectedLabels: [],
        comment: null,
        reused: true,
      };
    }
  }

  const session = await deps.runtime.createSession({
    title: `Classify issue #${facts.number} — ${facts.repo}`,
    agent: deps.agent,
    directory: input.directory,
    metadata: {
      source: "github-webhook",
      jobId: input.jobId,
      kind: "triage",
      repo: facts.repo,
      number: facts.number,
    },
    permissions: readOnlyPermissions(),
    model: deps.model,
  });
  const sessionId = session.id;
  appendJobEvent(input.db, input.jobId, "session-created", sessionId, now());

  if (!(await deps.runtime.ensureLocationActive(input.directory))) {
    throw new ClassificationError(
      { status: "failed", reason: "guard-not-active", sessionId },
      `guard hooks are not active in ${input.directory}`,
    );
  }
  appendJobEvent(input.db, input.jobId, "guard-active", undefined, now());

  const prompt = buildTriagePrompt({
    repo: facts.repo,
    number: facts.number,
    title: facts.title,
    body: facts.body,
    author: facts.author,
    authorAssociation: facts.authorAssociation,
    commentCount: facts.commentCount,
    allowedLabels: input.allowedLabels,
    currentLabels: facts.currentLabels,
    minConfidence: input.minConfidence,
  });
  await deps.runtime.prompt(sessionId, prompt);
  appendJobEvent(input.db, input.jobId, "prompted", undefined, now());

  const waitForAnswer = async (timeoutMs: number, stage: "initial" | "retry") => {
    if ((await deps.runtime.wait(sessionId, { timeoutMs })) === "timeout") {
      await deps.runtime.interrupt(sessionId);
      throw new ClassificationError(
        {
          status: "expired",
          reason: stage === "retry" ? "session-timeout-retry" : "session-timeout",
          sessionId,
        },
        `the classification session timed out (${stage})`,
      );
    }
    appendJobEvent(input.db, input.jobId, "idle", undefined, now());
  };

  await waitForAnswer(deps.timeoutMs, "initial");

  let parsed = parseContract((await deps.runtime.waitForAssistantText(sessionId, { since: null })) ?? "", triageResult);
  if (!parsed.ok) {
    deps.logger.warn("classification output did not match the contract; asking once more", {
      errors: parsed.errors,
      issue: facts.number,
    });
    const previous = deps.runtime.lastAssistantMessageId(sessionId);
    await deps.runtime.prompt(sessionId, TRIAGE_RETRY_PROMPT(parsed.errors));
    await waitForAnswer(Math.min(deps.timeoutMs, 5 * 60 * 1000), "retry");
    parsed = parseContract((await deps.runtime.waitForAssistantText(sessionId, { since: previous })) ?? "", triageResult);
    if (!parsed.ok) {
      throw new ClassificationError(
        { status: "failed", reason: "invalid-output", sessionId },
        `classification output stayed invalid: ${parsed.errors.slice(0, 3).join("; ")}`,
      );
    }
  }

  const result = parsed.value!;
  const { accepted, rejected } = selectLabels(
    result.labels,
    new Set(input.allowedLabels.map((label) => label.name)),
    input.minConfidence,
  );

  upsertIssueState(
    input.db,
    {
      repo: facts.repo,
      number: facts.number,
      intent: result.intent,
      confidence: result.confidence,
      bodyHash: input.bodyHash,
    },
    now(),
  );
  appendJobEvent(
    input.db,
    input.jobId,
    "classified",
    `intent=${result.intent} confidence=${result.confidence}`,
    now(),
  );

  return {
    intent: result.intent,
    confidence: result.confidence,
    acceptedLabels: accepted,
    rejectedLabels: rejected,
    comment: result.comment ?? null,
    sessionId,
    reused: false,
  };
}
