import type { z } from "zod";
import type { Logger } from "../log.ts";

/**
 * 输出契约的解析：围栏块 / 裸对象扫描 + schema 校验。默认纯函数、无 I/O（design §5.3）；
 * 调用方可选注入 logger，把 fail-closed 的失败明细记到 debug。
 * 解析失败即 fail closed——调用方只会追加一次纠偏 prompt，绝不带着半个答案去写 GitHub。
 */

/** 解析结果：ok 为真时 value 一定通过了 schema；errors 用于拼纠偏 prompt。 */
export interface ParseResult<T> {
  ok: boolean;
  value?: T;
  errors: string[];
  /** 检查过的候选块数量；回答啰嗦时用来诊断。 */
  blocks: number;
}

/** 按出现顺序收集 ```json / ``` 围栏块的内容。 */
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
 * 对**没有**围栏的 JSON 对象做配平括号扫描。围栏只是排版习惯，不属于契约：一个恰好以裸对象形式
 * 到达的正确回答不该被丢掉（真机观察到：agent 两次正确地回答但没加围栏，两次都被拒）。
 * 字符串与转义会被正确处理，所以消息体里出现 `}` 不会提前结束对象。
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

/** 容忍模型写出的尾随逗号：那是 JSONC 习惯，并不合法。 */
function stripTrailingCommas(value: string): string {
  return value.replace(/,(\s*[}\]])/g, "$1");
}

/**
 * 取最后一个通过 schema 的候选。agent 有时会先举个例，所以从后往前找，而不是信第一个候选（design §5.3）。
 */
export function parseContract<T>(text: string, schema: z.ZodType<T>, logger?: Logger): ParseResult<T> {
  const fenced = extractFencedBlocks(text);
  // 优先围栏块（更规范，通常也是唯一内容）；没有才去找裸对象。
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
  logger?.debug("输出：契约解析失败，按 fail-closed 处理", {
    mode: fenced.length > 0 ? "fenced" : "bare",
    blocks: candidates.length,
    textChars: text.length,
    errors: errors.slice(0, 5),
  });
  return { ok: false, errors, blocks: candidates.length };
}
