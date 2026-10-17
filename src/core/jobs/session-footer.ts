import type { ModelRef } from "../session/runtime.ts";

/**
 * The one-line session footer every published body carries — model · cost · session — so the three
 * publishing sites (review body, reply comment, draft pull request) cannot phrase it differently.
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
