import type { ModelRef } from "../session/runtime.ts";

/**
 * 每条发布正文都带的一行会话 footer——模型 · 成本 · 会话——让三个发布点（review 正文、答复评论、
 * 草稿 PR）没法各写各的。
 */
export function sessionFooter(input: {
  model?: ModelRef;
  cost?: { usd: number; tokens: number } | null;
  sessionId: string;
}): string {
  const footer: string[] = [];
  if (input.model) footer.push(`模型 ${input.model.providerID}/${input.model.id}`);
  if (input.cost) {
    footer.push(
      input.cost.usd > 0 ? `成本 $${input.cost.usd.toFixed(4)}（${input.cost.tokens} tokens）` : `${input.cost.tokens} tokens`,
    );
  }
  footer.push(`会话 ${input.sessionId}`);
  return footer.join(" · ");
}
