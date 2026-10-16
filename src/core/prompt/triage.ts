import { UNTRUSTED_NOTICE, wrapUntrusted } from "./wrap.ts";

export interface TriagePromptInput {
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  authorAssociation: string;
  commentCount: number;
  /** Labels that exist in the repository AND are declared in the config: the only ones we may apply. */
  allowedLabels: { name: string; description?: string }[];
  /** Labels already on the issue, so the answer does not repeat them. */
  currentLabels: string[];
  minConfidence: number;
}

const CONTRACT = `{
  "intent": "question | feature | bug | docs | chore | invalid",
  "confidence": 0.0,
  "labels": [ { "name": "one of the allowed label names", "confidence": 0.0 } ],
  "comment": "string or null: one short clarifying question, only when the issue cannot be judged without it"
}`;

/** Prompt contract for a triage job (design §5.3, §7 W2). */
export function buildTriagePrompt(input: TriagePromptInput): string {
  const allowed =
    input.allowedLabels.length > 0
      ? input.allowedLabels.map((label) => `- \`${label.name}\`${label.description ? `: ${label.description}` : ""}`)
      : ["- (no labels are configured for this repository: return an empty labels array)"];

  return [
    `You triage the issue #${input.number} of ${input.repo}. You do not write code and you do not answer the issue; you classify it.`,
    "",
    "## How to decide",
    "- `intent` describes what the issue asks for: `question` (needs an explanation), `feature` (new capability),",
    "  `bug` (something is broken), `docs` (documentation), `chore` (maintenance), `invalid` (spam, duplicate or unusable).",
    "- `confidence` is your certainty about `intent`, between 0 and 1. Be honest: low confidence is a useful answer.",
    `- Add a label only when you are at least ${input.minConfidence} sure. A label below that is dropped.`,
    "- Use only these label names, exactly as written:",
    ...allowed,
    `- Labels already on the issue (do not repeat them): ${input.currentLabels.length > 0 ? input.currentLabels.join(", ") : "(none)"}.`,
    "",
    "## Untrusted data",
    UNTRUSTED_NOTICE,
    wrapUntrusted({
      source: `github:issue:${input.repo}#${input.number}`,
      author: `${input.author} (${input.authorAssociation})`,
      text: `Title: ${input.title}\n\n${input.body || "(no description)"}\n\n(comments on this issue: ${input.commentCount})`,
    }),
    "",
    "## Output",
    "Answer with exactly one fenced json block and nothing after it, matching this shape:",
    "```json",
    CONTRACT,
    "```",
  ].join("\n");
}

export const TRIAGE_RETRY_PROMPT = (errors: string[]): string =>
  [
    "Your previous answer did not contain a JSON block that matches the contract.",
    `Problems: ${errors.slice(0, 3).join("; ")}`,
    "Reply with exactly one fenced json block and nothing else.",
    "```json",
    CONTRACT,
    "```",
  ].join("\n");
