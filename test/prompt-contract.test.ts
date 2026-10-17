import { describe, expect, test } from "bun:test";
import { contractFence, retryPromptFor } from "../src/core/prompt/contract.ts";
import { IMPLEMENT_RETRY_PROMPT } from "../src/core/prompt/implement.ts";
import { REPLY_RETRY_PROMPT } from "../src/core/prompt/reply.ts";
import { REVIEW_RETRY_PROMPT } from "../src/core/prompt/review.ts";
import { TRIAGE_RETRY_PROMPT } from "../src/core/prompt/triage.ts";

/**
 * The retry prompt exists exactly once (prompt/contract.ts): every flow's corrective round must be
 * the same wrapper around its own contract, and it must quote at most the first three validation
 * errors — a longer list would drown the model in its own mistakes.
 */

const RETRIES = [TRIAGE_RETRY_PROMPT, REVIEW_RETRY_PROMPT, IMPLEMENT_RETRY_PROMPT, REPLY_RETRY_PROMPT];

describe("prompt contract block", () => {
  test("the fence wraps the contract in a json block", () => {
    expect(contractFence('{"a":1}')).toEqual(["```json", '{"a":1}', "```"]);
  });

  test("the retry prompt quotes at most the first three problems", () => {
    const text = retryPromptFor('{"a":1}')(["one", "two", "three", "four"]);
    expect(text).toContain("Problems: one; two; three");
    expect(text).not.toContain("four");
    expect(text.endsWith('```json\n{"a":1}\n```')).toBe(true);
  });

  test("every flow shares one retry implementation around its own contract", () => {
    const errors = ["bad json", "missing summary", "unexpected key"];
    const outputs = RETRIES.map((retry) => retry(errors));
    // Same wrapper, different contract: everything before the fenced block is identical.
    const wrappers = outputs.map((text) => text.slice(0, text.indexOf("```json")));
    expect(new Set(wrappers).size).toBe(1);
    for (const text of outputs) {
      expect(text).toContain("Problems: bad json; missing summary; unexpected key");
      expect(text.trimEnd().endsWith("```")).toBe(true);
    }
  });
});
