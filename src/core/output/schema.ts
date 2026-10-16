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

const SEVERITY_ORDER: readonly string[] = ["nit", "minor", "major", "blocking"];

export function severityAtLeast(severity: string, minimum: string): boolean {
  return SEVERITY_ORDER.indexOf(severity) >= SEVERITY_ORDER.indexOf(minimum);
}
