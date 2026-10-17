import { z } from "zod";

/**
 * 三个输出契约的 zod schema：agent 的回答必须先过这里，才可能被写回 GitHub（design §5.3）。
 * 校验是安全边界——schema 决定形状，越界字段的去向则由代码层决定。
 */

/** 一条行内评论；line 指新版本文件里的行号（见 github/diff.ts）。 */
export const reviewComment = z.object({
  path: z.string().min(1),
  line: z.number().int().positive(),
  side: z.enum(["LEFT", "RIGHT"]).default("RIGHT"),
  severity: z.enum(["nit", "minor", "major", "blocking"]).default("minor"),
  body: z.string().min(1).max(4000),
});

/**
 * review 契约：agent 必须回答恰好一个这种形状的 JSON 对象，代码层在任何 GitHub 写动作之前完成校验（design §5.3）。
 */
export const reviewResult = z.object({
  summary: z.string().min(1).max(8000),
  verdict: z.enum(["ok", "concerns", "blocking"]).default("concerns"),
  comments: z.array(reviewComment).max(60).default([]),
});

export type ReviewComment = z.infer<typeof reviewComment>;
export type ReviewResult = z.infer<typeof reviewResult>;

/** triage 契约（design §5.3）。`intent` 驱动 M3 的 `ready` 流程。 */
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
 * 已授权 issue 上"干活"的契约（design §5.3）：reply 路径与（后续的）implement 路径回答同一形状，
 * 发布代码因此可以统一处理。
 */
export const workResult = z.object({
  outcome: z.enum(["implemented", "answered", "needs_info", "refused"]),
  branch: z.string().max(200).nullable().default(null),
  summary: z.string().min(1).max(8000),
  answer: z.string().max(8000).nullable().default(null),
  // 模型会用 null 表示"没有阻塞项"；接受它，别因此判一个本来没问题的回答不合格。
  blockers: z
    .array(z.string().max(500))
    .max(10)
    .nullish()
    .transform((value) => value ?? []),
});

export type WorkResult = z.infer<typeof workResult>;

/**
 * implement 路径不允许回答 `answered`：产出代码的会话必须交代代码的去向。用这个更窄的 schema
 * 也让"答错标签"能自愈——回答校验不过，唯一那轮纠偏会再问一次，而重试 prompt 里的契约不再提供那个错选项
 * （真机观察到：agent 提交了真实改动却回答 `answered`，成果因此被丢弃）。
 */
export const implementResult = workResult.extend({
  outcome: z.enum(["implemented", "needs_info", "refused"]),
});

export type ImplementResult = z.infer<typeof implementResult>;

const SEVERITY_ORDER: readonly string[] = ["nit", "minor", "major", "blocking"];

/** 严重级是否达到阈值；顺序为 nit < minor < major < blocking（未知值的索引为 -1）。 */
export function severityAtLeast(severity: string, minimum: string): boolean {
  return SEVERITY_ORDER.indexOf(severity) >= SEVERITY_ORDER.indexOf(minimum);
}
