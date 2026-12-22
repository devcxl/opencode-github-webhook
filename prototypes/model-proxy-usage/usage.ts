// 原型用：把 OpenAI 兼容 / Anthropic 的流式 usage 归一成同一组可计费 token 槽位。
// 归一约定（避免重复计数）：
//   inputTokens      = 未命中缓存的输入 token
//   cacheReadTokens  = 从缓存读取的输入 token
//   cacheWriteTokens = 写入缓存的输入 token
//   outputTokens     = 输出 token（OpenAI 的 reasoning token 是它的子集）
//   reasoningTokens  = 仅作观测，不额外计费
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  };
}

/** b 相对 a 的增量，负数按 0 处理（Anthropic 的 message_start/output_tokens 是占位值）。 */
export function subtractUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
    cacheReadTokens: Math.max(0, a.cacheReadTokens - b.cacheReadTokens),
    cacheWriteTokens: Math.max(0, a.cacheWriteTokens - b.cacheWriteTokens),
    reasoningTokens: Math.max(0, a.reasoningTokens - b.reasoningTokens),
  };
}

export function totalTokens(u: Usage): number {
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}

export interface ModelPrice {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** 缺省按 inputUsdPerMillion 计。 */
  cacheReadUsdPerMillion?: number;
  /** 缺省按 inputUsdPerMillion 计。 */
  cacheWriteUsdPerMillion?: number;
}

export type PriceTable = Record<string, ModelPrice>;

export function costUsd(usage: Usage, price: ModelPrice): number {
  const cacheRead = price.cacheReadUsdPerMillion ?? price.inputUsdPerMillion;
  const cacheWrite = price.cacheWriteUsdPerMillion ?? price.inputUsdPerMillion;
  return (
    (usage.inputTokens * price.inputUsdPerMillion +
      usage.cacheReadTokens * cacheRead +
      usage.cacheWriteTokens * cacheWrite +
      usage.outputTokens * price.outputUsdPerMillion) /
    1_000_000
  );
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * OpenAI 兼容 Chat Completions 的 usage 对象。
 * prompt_tokens 已包含 cached_tokens，因此未缓存输入 = prompt_tokens - cached_tokens。
 * completion_tokens 已包含 reasoning_tokens，不重复相加。
 */
export function parseOpenAIUsage(raw: unknown): Usage | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const prompt = asFiniteNumber(obj.prompt_tokens);
  const completion = asFiniteNumber(obj.completion_tokens);
  if (prompt === undefined && completion === undefined) return null;

  const promptDetails = asRecord(obj.prompt_tokens_details);
  const completionDetails = asRecord(obj.completion_tokens_details);
  const cachedRaw = asFiniteNumber(promptDetails?.cached_tokens) ?? 0;
  const promptTokens = prompt ?? 0;
  const cached = Math.min(cachedRaw, promptTokens);
  return {
    inputTokens: promptTokens - cached,
    outputTokens: completion ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    reasoningTokens: asFiniteNumber(completionDetails?.reasoning_tokens) ?? 0,
  };
}

/** Anthropic 非流式响应 / message_start 里的 usage 对象。 */
export function parseAnthropicUsage(raw: unknown): Usage | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const input = asFiniteNumber(obj.input_tokens);
  const output = asFiniteNumber(obj.output_tokens);
  const cacheRead = asFiniteNumber(obj.cache_read_input_tokens);
  const cacheWrite = asFiniteNumber(obj.cache_creation_input_tokens);
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return null;
  }
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cacheReadTokens: cacheRead ?? 0,
    cacheWriteTokens: cacheWrite ?? 0,
    reasoningTokens: 0,
  };
}

export interface AnthropicUsageUpdate {
  type: "message_start" | "message_delta";
  /** 到目前为止的累计 usage（分段定价时用增量）。 */
  cumulative: Usage;
  /** 相对上一次上报的增量；message_delta 的 output_tokens 是累计值，不是增量。 */
  delta: Usage;
}

/**
 * 汇总 Anthropic Messages 流式事件中的 usage：
 * - message_start.message.usage 给 input / cache_read / cache_creation / 初始 output_tokens（通常为 1）
 * - message_delta.usage.output_tokens 给最终累计 output_tokens，必须替换而不是相加
 */
export class AnthropicUsageAccumulator {
  private cumulative: Usage = emptyUsage();
  private seenStart = false;
  private seenDelta = false;

  get started(): boolean {
    return this.seenStart;
  }

  get finished(): boolean {
    return this.seenDelta;
  }

  get current(): Usage {
    return { ...this.cumulative };
  }

  handleEvent(event: unknown): AnthropicUsageUpdate | null {
    const obj = asRecord(event);
    if (!obj) return null;
    const type = obj.type;

    if (type === "message_start") {
      const message = asRecord(obj.message);
      const usage = parseAnthropicUsage(message?.usage);
      if (!usage) return null;
      this.seenStart = true;
      const delta = subtractUsage(usage, this.cumulative);
      this.cumulative = usage;
      return { type: "message_start", cumulative: { ...this.cumulative }, delta };
    }

    if (type === "message_delta") {
      const rawUsage = asRecord(obj.usage);
      if (!rawUsage) return null;
      const input = asFiniteNumber(rawUsage.input_tokens);
      const output = asFiniteNumber(rawUsage.output_tokens);
      const cacheRead = asFiniteNumber(rawUsage.cache_read_input_tokens);
      const cacheWrite = asFiniteNumber(rawUsage.cache_creation_input_tokens);
      if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) {
        return null;
      }
      const next: Usage = {
        inputTokens: input ?? this.cumulative.inputTokens,
        outputTokens: output ?? this.cumulative.outputTokens,
        cacheReadTokens: cacheRead ?? this.cumulative.cacheReadTokens,
        cacheWriteTokens: cacheWrite ?? this.cumulative.cacheWriteTokens,
        reasoningTokens: this.cumulative.reasoningTokens,
      };
      const delta = subtractUsage(next, this.cumulative);
      this.cumulative = next;
      this.seenDelta = true;
      return { type: "message_delta", cumulative: { ...this.cumulative }, delta };
    }

    return null;
  }
}

/** 粗估 token：按 4 个字符 ≈ 1 token；仅用于 provider 不返回 usage 时的降级兜底。 */
export function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

export function estimateUsage(inputText: string, outputText: string): Usage {
  return {
    inputTokens: estimateTokens(inputText),
    outputTokens: estimateTokens(outputText),
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
}
