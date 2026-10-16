import { z } from "zod";

/**
 * The review contract (design §5.3). The agent must answer with exactly one JSON object of this
 * shape; the code layer validates it before any GitHub write happens.
 */
export const reviewComment = z.object({
  path: z.string().min(1),
  line: z.number().int().positive(),
  side: z.enum(["LEFT", "RIGHT"]).default("RIGHT"),
  severity: z.enum(["nit", "minor", "major", "blocking"]).default("minor"),
  body: z.string().min(1).max(4000),
});

export const reviewResult = z.object({
  summary: z.string().min(1).max(8000),
  verdict: z.enum(["ok", "concerns", "blocking"]).default("concerns"),
  comments: z.array(reviewComment).max(60).default([]),
});

export type ReviewComment = z.infer<typeof reviewComment>;
export type ReviewResult = z.infer<typeof reviewResult>;

/** The triage contract (design §5.3). `intent` drives the M3 `ready` flow. */
export const triageLabels = z
  .array(
    z.object({
      name: z.string().min(1).max(50),
      confidence: z.number().min(0).max(1).default(0.5),
    }),
  )
  .max(10)
  .default([]);

export const triageResult = z.object({
  intent: z.enum(["question", "feature", "bug", "docs", "chore", "invalid"]),
  confidence: z.number().min(0).max(1).default(0.5),
  labels: triageLabels,
  comment: z.string().max(4000).nullable().default(null),
});

export type TriageResult = z.infer<typeof triageResult>;
export type TriageLabel = z.infer<typeof triageLabels>[number];

/**
 * The contract for work done on an authorised issue (design §5.3): the reply path and (later) the
 * implement path answer with the same shape, so the publishing code stays uniform.
 */
export const workResult = z.object({
  outcome: z.enum(["implemented", "answered", "needs_info", "refused"]),
  branch: z.string().max(200).nullable().default(null),
  summary: z.string().min(1).max(8000),
  answer: z.string().max(8000).nullable().default(null),
  // Models write `null` for "no blockers"; accept it rather than failing an otherwise good answer.
  blockers: z
    .array(z.string().max(500))
    .max(10)
    .nullish()
    .transform((value) => value ?? []),
});

export type WorkResult = z.infer<typeof workResult>;

/**
 * The implement path may not answer with `answered`: a session that produces code must say what it
 * did with it. Passing this narrower schema also makes a wrong label self-heal — the answer fails
 * validation, the single corrective round asks again, and the contract in the retry prompt no
 * longer offers the wrong option (observed live: the agent committed a real change and reported
 * `answered`, so the work was dropped).
 */
export const implementResult = workResult.extend({
  outcome: z.enum(["implemented", "needs_info", "refused"]),
});

export type ImplementResult = z.infer<typeof implementResult>;

const SEVERITY_ORDER: readonly string[] = ["nit", "minor", "major", "blocking"];

export function severityAtLeast(severity: string, minimum: string): boolean {
  return SEVERITY_ORDER.indexOf(severity) >= SEVERITY_ORDER.indexOf(minimum);
}
