import type { z } from "zod";

export interface ParseResult<T> {
  ok: boolean;
  value?: T;
  errors: string[];
  /** How many candidate blocks were inspected; useful for diagnosing a chatty answer. */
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

/**
 * Balanced-brace scan for JSON objects that were *not* fenced. The fence is a formatting habit, not
 * part of the contract: a real answer that happens to arrive as a bare object must not be thrown
 * away (observed live: the agent answered correctly twice with no fence, and both were rejected).
 * Strings and escapes are respected so a `}` inside a message does not end the object early.
 */
export function extractJsonObjects(text: string, limit = 5): string[] {
  const objects: string[] = [];
  let index = 0;

  while (objects.length < limit) {
    const start = text.indexOf("{", index);
    if (start === -1) break;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;

    for (let position = start; position < text.length; position += 1) {
      const char = text[position]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          end = position;
          break;
        }
      }
    }

    if (end === -1) break;
    objects.push(text.slice(start, end + 1));
    index = end + 1;
  }

  return objects;
}

function stripTrailingCommas(value: string): string {
  return value.replace(/,(\s*[}\]])/g, "$1");
}

/**
 * Take the last candidate that satisfies the schema. Agents sometimes print an example first, so we
 * walk backwards instead of trusting the first candidate (design §5.3).
 */
export function parseContract<T>(text: string, schema: z.ZodType<T>): ParseResult<T> {
  const fenced = extractFencedBlocks(text);
  // Fenced blocks first (preferred, and usually the only content); then any bare object.
  const candidates = fenced.length > 0 ? fenced : extractJsonObjects(text);
  const errors: string[] = [];

  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const raw = candidates[index]!;
    let json: unknown;
    try {
      json = JSON.parse(stripTrailingCommas(raw));
    } catch (error) {
      errors.push(`candidate ${index + 1}: invalid JSON (${(error as Error).message})`);
      continue;
    }
    const parsed = schema.safeParse(json);
    if (parsed.success) return { ok: true, value: parsed.data, errors, blocks: candidates.length };
    errors.push(
      `candidate ${index + 1}: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
    );
  }

  if (candidates.length === 0) errors.push("no fenced json block and no JSON object found");
  return { ok: false, errors, blocks: candidates.length };
}
