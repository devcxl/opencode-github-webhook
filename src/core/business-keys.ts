import { createHash } from "node:crypto";

/**
 * The business identity of a piece of work: the dedupe key every construction site must agree on
 * byte for byte (design §9.2). The webhook router and the reconcile planner both build these keys,
 * and persisted rows depend on their exact format — one implementation, so the two paths cannot
 * drift apart. Pinned by the golden-string tests in `test/dedupe-keys.test.ts`.
 */

/** Identifies "the same issue content", so an edit produces a new job while a replay does not. */
export function issueBodyHash(title: string, body: string): string {
  return createHash("sha256").update(`${title}\n\n${body}`, "utf8").digest("hex").slice(0, 16);
}

export function reviewKey(repo: string, number: number, headSha: string): string {
  return `review:${repo}#${number}@${headSha}`;
}

export function triageKey(repo: string, number: number, bodyHash: string): string {
  return `triage:${repo}#${number}@${bodyHash}`;
}

export function readyKey(repo: string, number: number, bodyHash: string): string {
  return `ready:${repo}#${number}@${bodyHash}`;
}
