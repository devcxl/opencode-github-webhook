import { UNTRUSTED_NOTICE, wrapUntrusted } from "./wrap.ts";
import { WORK_CONTRACT } from "./reply.ts";

export interface ImplementPromptInput {
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  baseRef: string;
  /** Branch the working directory has checked out; the agent commits here. */
  branch: string;
  /** Command the tool will run afterwards; the agent does not need to report its own result. */
  testCommand?: string;
}

/** Prompt contract for implementing an authorised issue (design §7 W3). */
export function buildImplementPrompt(input: ImplementPromptInput): string {
  return [
    `You implement issue #${input.number} of ${input.repo} (${input.title}).`,
    `Your working directory is a git worktree with branch \`${input.branch}\` checked out on top of \`${input.baseRef}\`.`,
    "",
    "## How to work",
    "- Read the issue, then read the repository: its conventions, the modules you touch, and the tests that already cover them.",
    "- Make the smallest change that solves the issue, in the project's own style. Add or update tests when the change calls for it, and update documentation that the change makes wrong.",
    "- Run the project's tests while you work.",
    "- Commit your work on this branch with a message that references the issue (`#N`).",
    input.testCommand
      ? `- The tool runs \`${input.testCommand}\` afterwards for the authoritative result: your own test runs do not have to be reported.`
      : "- The tool runs the repository's configured test command afterwards, if one is configured.",
    "- The tool — not you — pushes the branch and opens a draft pull request. Never push, never merge, never change repository settings.",
    "",
    "## Rules for the outcome",
    "- `implemented`: the change is committed. Put the branch name in `branch` and describe what you did in `summary`.",
    "- `needs_info`: you cannot proceed without information only the reporter has — list them in `blockers`.",
    "- `refused`: the issue asks for something out of scope or inappropriate — explain briefly in `summary`.",
    "",
    UNTRUSTED_NOTICE,
    wrapUntrusted({
      source: `github:issue:${input.repo}#${input.number}`,
      author: input.author,
      text: `Title: ${input.title}\n\n${input.body || "(no description)"}`,
    }),
    "",
    "## Output",
    "Your **final message must contain the fenced json block and nothing else**: do not narrate your work, do not summarise in prose.",
    "Answer with exactly one fenced json block, matching this shape:",
    "```json",
    WORK_CONTRACT,
    "```",
  ].join("\n");
}

export const IMPLEMENT_RETRY_PROMPT = (errors: string[]): string =>
  [
    "Your previous answer did not contain a JSON block that matches the contract.",
    `Problems: ${errors.slice(0, 3).join("; ")}`,
    "Reply with exactly one fenced json block and nothing else.",
    "```json",
    WORK_CONTRACT,
    "```",
  ].join("\n");
