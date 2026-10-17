// issue 分类的唯一实现：跑一次 triage 契约会话，把回答按契约校验后落库。
// triage job 与 ready 流程都走这里，两条流程才不会对同一个 issue 得出不同判断。
import type { Database } from "bun:sqlite";
import type { Logger } from "../log.ts";
import { triageResult, type TriageLabel } from "../output/schema.ts";
import { buildTriagePrompt, TRIAGE_RETRY_PROMPT } from "../prompt/triage.ts";
import type { BotSessionRuntime, ModelRef } from "../session/runtime.ts";
import { appendJobEvent } from "../store/db.ts";
import { getIssueState, upsertIssueState } from "../store/issueState.ts";
import { runContractSession, type BudgetLimits } from "./session-run.ts";

/** 已存分类结果在被重新推导前的默认有效期。 */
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
  /** 回答 triage 契约的 agent；与 triage job 用的是同一个。 */
  agent: string;
  model?: ModelRef;
  timeoutMs: number;
  now?: () => number;
}

export interface Classification {
  intent: string;
  confidence: number;
  /** agent 提议的 label，已按允许集合与置信度阈值过滤。 */
  acceptedLabels: string[];
  rejectedLabels: string[];
  comment: string | null;
  sessionId?: string;
  /** 为 true 表示复用了已存的分类结果，没有再去问模型。 */
  reused: boolean;
}

export interface ClassifyInput {
  db: Database;
  jobId: string;
  facts: IssueFacts;
  /** issue 的内容标识；落库后，之后的运行才能复用这次分类。 */
  bodyHash: string;
  /** 纯文本会话所用的目录（由调用方负责创建与清理）。 */
  directory: string;
  /** agent 可以提议的 label；空列表表示"没有配置标签集合"。 */
  allowedLabels: { name: string; description?: string }[];
  minConfidence: number;
  /** 同一 body hash 已存有未过期的分类结果时，跳过模型调用。 */
  reuse?: boolean;
  /** 分类会话的消耗上限（design §9.5）。 */
  budget?: BudgetLimits;
  maxAgeMs?: number;
}

/** 只保留 agent 有权使用、且达到置信度阈值的 label。 */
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

/** 已存分类结果不可复用的原因，只用于 debug 日志。 */
type ReuseMiss = "no-state" | "body-changed" | "expired";

function inspectStoredClassification(
  db: Database,
  input: { repo: string; number: number; bodyHash: string; now?: number; maxAgeMs?: number },
): { stored: { intent: string; confidence: number } | null; miss: ReuseMiss | null } {
  const state = getIssueState(db, input.repo, input.number);
  if (!state || !state.intent) return { stored: null, miss: "no-state" };
  if (state.bodyHash !== input.bodyHash) return { stored: null, miss: "body-changed" };
  const age = (input.now ?? Date.now()) - (state.triagedAt ?? 0);
  if (age > (input.maxAgeMs ?? DEFAULT_REUSE_MS)) return { stored: null, miss: "expired" };
  return { stored: { intent: state.intent, confidence: state.confidence ?? 0 }, miss: null };
}

/**
 * 这份 issue 内容已存的分类结果；没有可用结果时返回 null：还没有状态、正文变了（issue 被编辑过）、
 * 或已过期不可信。
 */
export function storedClassification(
  db: Database,
  input: { repo: string; number: number; bodyHash: string; now?: number; maxAgeMs?: number },
): { intent: string; confidence: number } | null {
  return inspectStoredClassification(db, input).stored;
}

/**
 * 问分类 agent 这个 issue 是什么，按契约校验回答，并落库结果。
 *
 * "理解一个 issue"只在这里发生：triage job 用它挑 label，`ready` 流程用它决定是答复还是改代码。
 * 只留一份实现，两条流程才不会对同一个 issue 长出两套判断。
 */
export async function classifyIssue(deps: ClassifyDeps, input: ClassifyInput): Promise<Classification> {
  const now = deps.now ?? Date.now;
  const { facts } = input;

  if (input.reuse) {
    const { stored, miss } = inspectStoredClassification(input.db, {
      repo: facts.repo,
      number: facts.number,
      bodyHash: input.bodyHash,
      now: now(),
      ...(input.maxAgeMs === undefined ? {} : { maxAgeMs: input.maxAgeMs }),
    });
    if (stored) {
      deps.logger.info("作业：复用已存的分类结果", {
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
    deps.logger.debug("作业：分类结果不可复用，改为询问模型", {
      repo: facts.repo,
      issue: facts.number,
      jobId: input.jobId,
      reason: miss,
    });
  }

  deps.logger.debug("作业：分类会话开始", {
    repo: facts.repo,
    issue: facts.number,
    jobId: input.jobId,
    allowedLabels: input.allowedLabels.map((label) => label.name),
    currentLabels: facts.currentLabels,
    minConfidence: input.minConfidence,
    budgeted: Boolean(input.budget),
  });

  const { value: result, sessionId } = await runContractSession(deps, {
    db: input.db,
    jobId: input.jobId,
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
    ...(deps.model ? { model: deps.model } : {}),
    timeoutMs: deps.timeoutMs,
    prompt: buildTriagePrompt({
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
    }),
    retryPrompt: TRIAGE_RETRY_PROMPT,
    schema: triageResult,
    ...(input.budget ? { budget: input.budget } : {}),
  });

  const { accepted, rejected } = selectLabels(
    result.labels,
    new Set(input.allowedLabels.map((label) => label.name)),
    input.minConfidence,
  );

  deps.logger.debug("作业：分类结果与 label 过滤", {
    repo: facts.repo,
    issue: facts.number,
    jobId: input.jobId,
    intent: result.intent,
    confidence: result.confidence,
    proposed: result.labels.map((label) => `${label.name}@${label.confidence}`),
    accepted,
    rejected,
    hasComment: Boolean(result.comment),
  });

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
