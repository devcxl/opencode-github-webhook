import { describe, expect, test } from "bun:test";
import { contractFence, retryPromptFor } from "../src/core/prompt/contract.ts";
import { IMPLEMENT_RETRY_PROMPT } from "../src/core/prompt/implement.ts";
import { REPLY_RETRY_PROMPT } from "../src/core/prompt/reply.ts";
import { REVIEW_RETRY_PROMPT } from "../src/core/prompt/review.ts";
import { TRIAGE_RETRY_PROMPT } from "../src/core/prompt/triage.ts";

/**
 * retry prompt 只有一份实现（prompt/contract.ts）：每条流程的纠错轮都必须是同一个包装，
 * 各自只换入自己的契约；且最多只引用前三条校验错误——更长的列表只会让模型淹没在自己的错误里。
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
    // 包装相同、契约不同：代码块之前的部分完全一致。
    const wrappers = outputs.map((text) => text.slice(0, text.indexOf("```json")));
    expect(new Set(wrappers).size).toBe(1);
    for (const text of outputs) {
      expect(text).toContain("Problems: bad json; missing summary; unexpected key");
      expect(text.trimEnd().endsWith("```")).toBe(true);
    }
  });
});
