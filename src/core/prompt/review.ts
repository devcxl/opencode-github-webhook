import { UNTRUSTED_NOTICE, wrapUntrusted } from "./wrap.ts";

export interface ReviewPromptInput {
  repo: string;
  prNumber: number;
  title: string;
  body: string;
  author: string;
  baseRef: string;
  headRef: string;
  headSha: string;
  diffPath: string;
  diffLines: number;
  truncated: boolean;
  changedFiles: number;
  changedLines: number;
  minSeverity: string;
  /** file path -> compact list of new-file line numbers that a comment may target */
  commentable: { path: string; lines: string }[];
}

const CONTRACT = `{
  "summary": "string: short review summary in the language of the pull request",
  "verdict": "ok | concerns | blocking",
  "comments": [
    {
      "path": "repository relative path, exactly as in the diff",
      "line": 42,
      "side": "RIGHT",
      "severity": "nit | minor | major | blocking",
      "body": "what is wrong and what to do instead"
    }
  ]
}`;

/** Prompt contract for a review job (design §5.3, §7 W1). */
export function buildReviewPrompt(input: ReviewPromptInput): string {
  return [
    `You review the pull request #${input.prNumber} of ${input.repo} (${input.headRef} -> ${input.baseRef}, head ${input.headSha.slice(0, 12)}).`,
    `Your working directory is a git worktree checked out at the pull request head.`,
    "",
    "## How to work",
    `1. Read \`${input.diffPath}\` — the complete diff of this pull request (${input.diffLines} lines${input.truncated ? ", truncated: read individual files for the rest" : ""}).`,
    "2. Read the changed files to judge context: callers, tests, invariants, error handling.",
    "3. Search the repository when you need to check how a symbol is used elsewhere.",
    "4. Do not modify files. Do not run commands that write to the repository.",
    "",
    UNTRUSTED_NOTICE,
    wrapUntrusted({
      source: `github:pull_request:${input.repo}#${input.prNumber}`,
      author: input.author,
      text: `Title: ${input.title}\n\n${input.body || "(no description)"}`,
    }),
    "",
    "## Line numbers (read carefully)",
    "`line` is the line number in the **new version of the file** — the number an editor shows after the change is applied.",
    "It is NOT the line number inside the diff file, and NOT the hunk position.",
    "Only these lines accept a comment; anything else is dropped before publishing:",
    ...(input.commentable.length > 0
      ? input.commentable.map((entry) => `- \`${entry.path}\`: ${entry.lines}`)
      : ["- (no commentable lines were reported for this change)"]),
    "",
    "## What a good finding is",
    `- Report only what you can justify from the code in front of you (${input.changedFiles} files, ${input.changedLines} changed lines in this pull request).`,
    "- Prefer correctness, data loss, security, concurrency and error handling over style.",
    "- Every comment must use one of the line numbers listed above. Other numbers are dropped (a new file starts at 1).",
    `- Report at severity \`${input.minSeverity}\` or higher. Use \`nit\` only for real style problems.`,
    "- If the change is sound, say so: empty `comments` with verdict `ok` is a valid and useful answer.",
    "",
    "## Output",
    `Answer with exactly one fenced json block and nothing after it, matching this shape:`,
    "```json",
    CONTRACT,
    "```",
  ].join("\n");
}

export const REVIEW_RETRY_PROMPT = (errors: string[]): string =>
  [
    "Your previous answer did not contain a JSON block that matches the contract.",
    `Problems: ${errors.slice(0, 3).join("; ")}`,
    "Reply with exactly one fenced json block and nothing else.",
    "```json",
    CONTRACT,
    "```",
  ].join("\n");
