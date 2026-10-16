import type { z } from "zod";

export interface ParseResult<T> {
  ok: boolean;
  value?: T;
  errors: string[];
  /** How many fenced blocks were inspected; useful for diagnosing a chatty answer. */
  blocks: number;
}

/** Collect the contents of ```json / ``` fenced blocks, in order of appearance. */
export function extractFencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  const pattern = /```(?:json|jsonc)?\s*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match[1]) blocks.push(match[1].trim());
  }
  return blocks;
}

function stripTrailingCommas(value: string): string {
  return value.replace(/,(\s*[}\]])/g, "$1");
}

/**
 * Take the last fenced block that satisfies the schema. Agents sometimes print an example first,
 * so we walk backwards instead of trusting the first block (design §5.3).
 */
export function parseContract<T>(text: string, schema: z.ZodType<T>): ParseResult<T> {
  const blocks = extractFencedBlocks(text);
  const errors: string[] = [];

  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const raw = blocks[index]!;
    let json: unknown;
    try {
      json = JSON.parse(stripTrailingCommas(raw));
    } catch (error) {
      errors.push(`block ${index + 1}: invalid JSON (${(error as Error).message})`);
      continue;
    }
    const parsed = schema.safeParse(json);
    if (parsed.success) return { ok: true, value: parsed.data, errors, blocks: blocks.length };
    errors.push(
      `block ${index + 1}: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
    );
  }

  if (blocks.length === 0) errors.push("no fenced json block found");
  return { ok: false, errors, blocks: blocks.length };
}
