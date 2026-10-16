import { UNTRUSTED_NOTICE, wrapUntrusted } from "./wrap.ts";

export interface ReplyPromptInput {
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  /** Branch the working directory is checked out at, so the agent knows what it is reading. */
  baseRef: string;
  hasCheckout: boolean;
}

export const WORK_CONTRACT = `{
  "outcome": "answered | needs_info | refused",
  "branch": null,
  "summary": "one short paragraph: what you did or why you stopped",
  "answer": "string or null: the reply to post on the issue, markdown, in the language of the issue",
  "blockers": ["what is missing, when outcome is needs_info"]
}`;

/** Prompt contract for answering a question on an authorised issue (design §7 W3). */
export function buildReplyPrompt(input: ReplyPromptInput): string {
  return [
    `You answer the question in issue #${input.number} of ${input.repo}. You are not writing code, and nobody is waiting to review a patch: either answer, or say precisely what is missing.`,
    "",
    "## How to work",
    input.hasCheckout
      ? `- Your working directory is a read-only checkout of \`${input.baseRef}\`. Read files, search the repository, and check the docs before you claim anything.`
      : "- You have no checkout of the repository: answer from the issue text only, and say so if that is not enough.",
    "- Ground every statement in what you actually read. If the repository does not answer the question, say what you would need instead of guessing.",
    "- Do not modify files. Do not run commands that write anything.",
    "",
    "## Rules for the outcome",
    "- `answered`: you can answer now — put the reply in `answer` (markdown, same language as the issue).",
    "- `needs_info`: the question cannot be answered without information only the reporter has — list them in `blockers`.",
    "- `refused`: the request is out of scope or inappropriate — explain briefly in `summary`.",
    "",
    UNTRUSTED_NOTICE,
    wrapUntrusted({
      source: `github:issue:${input.repo}#${input.number}`,
      author: input.author,
      text: `Title: ${input.title}\n\n${input.body || "(no description)"}`,
    }),
    "",
    "## Output",
    "Your **final message must contain the fenced json block and nothing else**: do not narrate your exploration, do not summarise in prose, do not add a closing remark.",
    "Answer with exactly one fenced json block, matching this shape:",
    "```json",
    WORK_CONTRACT,
    "```",
  ].join("\n");
}

export const REPLY_RETRY_PROMPT = (errors: string[]): string =>
  [
    "Your previous answer did not contain a JSON block that matches the contract.",
    `Problems: ${errors.slice(0, 3).join("; ")}`,
    "Reply with exactly one fenced json block and nothing else.",
    "```json",
    WORK_CONTRACT,
    "```",
  ].join("\n");
