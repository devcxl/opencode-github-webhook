import { describe, expect, test } from "bun:test";
import { commentableLines, formatLineRanges, partitionCommentable } from "../src/core/github/diff.ts";
import { extractFencedBlocks, extractJsonObjects, parseContract } from "../src/core/output/parse.ts";
import { reviewResult, severityAtLeast } from "../src/core/output/schema.ts";

const PATCH = [
  "@@ -10,7 +10,9 @@ export function handler() {",
  "  const a = 1;",
  "-  const b = 2;",
  "+  const b = 3;",
  "+  const c = 4;",
  "   return a + b;",
  " }",
].join("\n");

describe("inline comment locations", () => {
  test("collects the new-file lines covered by the hunks", () => {
    const lines = commentableLines(PATCH);
    // hunk starts at new line 10: "const a = 1;" = 10, "const b = 3;" = 11, "const c = 4;" = 12,
    // "return a + b;" = 13, "}" = 14. The removed line never consumes a new-file number.
    expect([...lines].sort((a, b) => a - b)).toEqual([10, 11, 12, 13, 14]);
  });

  test("handles multiple hunks and a missing newline marker", () => {
    const patch = ["@@ -1,2 +1,2 @@", " a", "+b", "@@ -20,1 +21,2 @@", "+c", "\\ No newline at end of file"].join("\n");
    expect([...commentableLines(patch)].sort((a, b) => a - b)).toEqual([1, 2, 21]);
  });

  test("ignores the trailing newline of a patch (no phantom last line)", () => {
    const patch = ["@@ -0,0 +1,2 @@", "+a", "+b", ""].join("\n");
    expect([...commentableLines(patch)].sort((a, b) => a - b)).toEqual([1, 2]);
  });

  test("returns an empty set for a missing patch (binary or truncated file)", () => {
    expect(commentableLines(null).size).toBe(0);
    expect(commentableLines(undefined).size).toBe(0);
  });

  test("formats line ranges compactly", () => {
    expect(formatLineRanges(new Set([1, 2, 3, 7]))).toBe("1-3, 7");
    expect(formatLineRanges(new Set())).toBe("");
    expect(formatLineRanges(new Set([5]))).toBe("5");
    expect(formatLineRanges(new Set([9, 8, 10]))).toBe("8-10");
  });

  test("partitions comments into located and dropped", () => {
    const patches = new Map<string, string | null>([["src/a.ts", PATCH]]);
    const result = partitionCommentable(
      [
        { path: "src/a.ts", line: 11, side: "RIGHT" as const },
        { path: "src/a.ts", line: 999, side: "RIGHT" as const },
        { path: "src/unknown.ts", line: 1, side: "RIGHT" as const },
        { path: "src/a.ts", line: 11, side: "LEFT" as const },
      ],
      patches,
    );
    expect(result.located).toHaveLength(1);
    expect(result.dropped).toHaveLength(3);
  });
});

describe("output contract parsing", () => {
  test("extracts fenced blocks", () => {
    const text = "here you go\n```json\n{\"a\":1}\n```\nand\n```\n{\"b\":2}\n```";
    expect(extractFencedBlocks(text)).toEqual(['{"a":1}', '{"b":2}']);
  });

  test("accepts a valid review payload", () => {
    const text = ["Some prose.", "```json", JSON.stringify({ summary: "looks fine", verdict: "ok", comments: [] }), "```"].join("\n");
    const result = parseContract(text, reviewResult);
    expect(result.ok).toBe(true);
    expect(result.value?.verdict).toBe("ok");
  });

  test("applies the schema defaults for severity and side", () => {
    const text = [
      "```json",
      JSON.stringify({
        summary: "s",
        verdict: "concerns",
        comments: [{ path: "src/a.ts", line: 3, body: "this is wrong" }],
      }),
      "```",
    ].join("\n");
    const result = parseContract(text, reviewResult);
    expect(result.value?.comments[0]).toMatchObject({ severity: "minor", side: "RIGHT" });
  });

  test("prefers the last valid block when the agent prints an example first", () => {
    const text = [
      "```json",
      JSON.stringify({ summary: "EXAMPLE" }),
      "```",
      "```json",
      JSON.stringify({ summary: "REAL", verdict: "blocking", comments: [] }),
      "```",
    ].join("\n");
    expect(parseContract(text, reviewResult).value?.summary).toBe("REAL");
  });

  test("tolerates trailing commas", () => {
    const text = '```json\n{"summary":"s","verdict":"ok","comments":[],}\n```';
    expect(parseContract(text, reviewResult).ok).toBe(true);
  });

  test("accepts a bare JSON object when the agent forgot the fence", () => {
    // Observed live: the answer was correct but unfenced, and the job failed on formatting alone.
    const text = 'Here is the answer:\n{\n  "summary": "s",\n  "verdict": "ok",\n  "comments": []\n}\nHope it helps.';
    const result = parseContract(text, reviewResult);
    expect(result.ok).toBe(true);
    expect(result.value?.summary).toBe("s");
  });

  test("bare-object scanning respects braces inside strings and picks the last valid object", () => {
    const text = [
      'first attempt {"summary": "text with } inside", "verdict": "ok", "comments": []}',
      'final answer {"summary": "real", "verdict": "blocking", "comments": []}',
    ].join("\n");
    const result = parseContract(text, reviewResult);
    expect(result.value?.summary).toBe("real");
  });

  test("extractJsonObjects stops at an unterminated object instead of guessing", () => {
    expect(extractJsonObjects('prefix {"summary": "unterminated')).toEqual([]);
    expect(extractJsonObjects('{"a": {"b": 1}} trailing')).toEqual(['{"a": {"b": 1}}']);
  });

  test("fails closed with a reason when nothing matches", () => {
    expect(parseContract("no json here", reviewResult)).toMatchObject({
      ok: false,
      errors: ["no fenced json block and no JSON object found"],
    });
    const bad = '```json\n{"summary":42}\n```';
    const result = parseContract(bad, reviewResult);
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("summary");
  });

  test("severity ordering", () => {
    expect(severityAtLeast("major", "minor")).toBe(true);
    expect(severityAtLeast("nit", "minor")).toBe(false);
    expect(severityAtLeast("blocking", "blocking")).toBe(true);
  });
});
