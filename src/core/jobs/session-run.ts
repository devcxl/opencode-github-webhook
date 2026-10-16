import type { Database } from "bun:sqlite";
import type { z } from "zod";
import type { Logger } from "../log.ts";
import { parseContract } from "../output/parse.ts";
import type { PermissionRule } from "../session/runtime.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/db.ts";

export interface ContractSessionDeps {
  runtime: BotSessionRuntime;
  logger: Logger;
  now?: () => number;
}

export interface ContractSessionFailure {
  /** Job outcome this failure maps to: a session timeout is worth retrying, the rest are not. */
  status: "failed" | "expired";
  reason: string;
  sessionId?: string;
}

/** Raised when an agent session did not deliver a usable answer; carries the job outcome it maps to. */
export class ContractSessionError extends Error {
  readonly status: "failed" | "expired";
  readonly reason: string;
  readonly sessionId: string | undefined;

  constructor(failure: ContractSessionFailure, message: string) {
    super(message);
    this.name = "ContractSessionError";
    this.status = failure.status;
    this.reason = failure.reason;
    this.sessionId = failure.sessionId;
  }
}

export interface ContractSessionInput<T> {
  db: Database;
  jobId: string;
  title: string;
  agent: string;
  /** Directory the session works in: a scratch directory or an isolated git worktree. */
  directory: string;
  metadata: Record<string, unknown>;
  permissions: PermissionRule[];
  model?: ModelRef;
  timeoutMs: number;
  prompt: string;
  /** Prompt for the single corrective round when the first answer misses the contract. */
  retryPrompt: (errors: string[]) => string;
  schema: z.ZodType<T>;
}

export interface ContractSessionResult<T> {
  value: T;
  sessionId: string;
}

/**
 * Run one agent session that must answer with a JSON contract, with the machinery every job needs
 * and the details it must not get wrong:
 *
 * - the **activation gate** before the first prompt, so the guard hooks are registered
 *   (docs/research §C15/C16) — failing closed instead of prompting unguarded;
 * - assistant text is awaited by **message id**, because the durable text event can arrive after
 *   the session reports itself idle (M2 finding);
 * - exactly **one** corrective round, then fail closed;
 * - failures are tagged with the job outcome they map to, so callers never re-derive it.
 */
export async function runContractSession<T>(
  deps: ContractSessionDeps,
  input: ContractSessionInput<T>,
): Promise<ContractSessionResult<T>> {
  const now = deps.now ?? Date.now;

  const session = await deps.runtime.createSession({
    title: input.title,
    agent: input.agent,
    directory: input.directory,
    metadata: input.metadata,
    permissions: input.permissions,
    model: input.model,
  });
  const sessionId = session.id;
  appendJobEvent(input.db, input.jobId, "session-created", sessionId, now());

  if (!(await deps.runtime.ensureLocationActive(input.directory))) {
    throw new ContractSessionError(
      { status: "failed", reason: "guard-not-active", sessionId },
      `guard hooks are not active in ${input.directory}`,
    );
  }
  appendJobEvent(input.db, input.jobId, "guard-active", undefined, now());

  await deps.runtime.prompt(sessionId, input.prompt);
  appendJobEvent(input.db, input.jobId, "prompted", undefined, now());

  const waitForAnswer = async (timeoutMs: number, stage: "initial" | "retry") => {
    if ((await deps.runtime.wait(sessionId, { timeoutMs })) === "timeout") {
      await deps.runtime.interrupt(sessionId);
      throw new ContractSessionError(
        { status: "expired", reason: stage === "retry" ? "session-timeout-retry" : "session-timeout", sessionId },
        `the session timed out (${stage})`,
      );
    }
    appendJobEvent(input.db, input.jobId, "idle", undefined, now());
  };

  await waitForAnswer(input.timeoutMs, "initial");

  let parsed = parseContract((await deps.runtime.waitForAssistantText(sessionId, { since: null })) ?? "", input.schema);
  if (!parsed.ok) {
    deps.logger.warn("answer did not match the contract; asking once more", {
      jobId: input.jobId,
      errors: parsed.errors,
    });
    const previous = deps.runtime.lastAssistantMessageId(sessionId);
    await deps.runtime.prompt(sessionId, input.retryPrompt(parsed.errors));
    await waitForAnswer(Math.min(input.timeoutMs, 5 * 60 * 1000), "retry");
    parsed = parseContract((await deps.runtime.waitForAssistantText(sessionId, { since: previous })) ?? "", input.schema);
    if (!parsed.ok) {
      throw new ContractSessionError(
        { status: "failed", reason: "invalid-output", sessionId },
        `answer stayed invalid: ${parsed.errors.slice(0, 3).join("; ")}`,
      );
    }
  }

  return { value: parsed.value!, sessionId };
}
