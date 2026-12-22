import type { PriceTable } from "./usage.ts";

/** 示例价格（USD / 百万 token），仅用于原型演示；生产应做成配置。 */
export const PRICES: PriceTable = {
  "gpt-4o-mini": {
    inputUsdPerMillion: 0.15,
    outputUsdPerMillion: 0.6,
    cacheReadUsdPerMillion: 0.075,
  },
  "gpt-4o-mini-no-usage": {
    inputUsdPerMillion: 0.15,
    outputUsdPerMillion: 0.6,
    cacheReadUsdPerMillion: 0.075,
  },
  "claude-3-5-sonnet-20241022": {
    inputUsdPerMillion: 3,
    outputUsdPerMillion: 15,
    cacheReadUsdPerMillion: 0.3,
    cacheWriteUsdPerMillion: 3.75,
  },
};

export function openAiEvents(options: { model?: string; includeUsage?: boolean } = {}): string[] {
  const model = options.model ?? "gpt-4o-mini";
  const id = "chatcmpl-68-demo";
  const chunk = (choices: Record<string, unknown>[], extra: Record<string, unknown> = {}): string =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: 1766400000,
      model,
      choices,
      ...extra,
    })}\n\n`;

  const events = [
    chunk([{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null }]),
    chunk([{ index: 0, delta: { content: " world!" }, finish_reason: null }]),
    chunk([{ index: 0, delta: {}, finish_reason: "stop" }], { usage: null }),
  ];
  if (options.includeUsage !== false) {
    events.push(
      chunk([], {
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 300,
          total_tokens: 1500,
          prompt_tokens_details: { cached_tokens: 200 },
          completion_tokens_details: { reasoning_tokens: 50 },
        },
      }),
    );
  }
  events.push("data: [DONE]\n\n");
  return events;
}

export function anthropicEvents(
  options: {
    model?: string;
    includeMessageStart?: boolean;
    includeMessageDelta?: boolean;
    text?: string;
    deltaOutputTokens?: number;
  } = {},
): string[] {
  const model = options.model ?? "claude-3-5-sonnet-20241022";
  const events: string[] = [];
  if (options.includeMessageStart !== false) {
    events.push(
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_68_demo",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 1000,
            cache_creation_input_tokens: 200,
            cache_read_input_tokens: 5000,
            output_tokens: 1,
          },
        },
      })}\n\n`,
    );
  }
  events.push(
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}\n\n`,
  );
  events.push(
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: options.text ?? "Hi there" },
    })}\n\n`,
  );
  if (options.includeMessageDelta !== false) {
    events.push(
      `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: options.deltaOutputTokens ?? 400 },
      })}\n\n`,
    );
  }
  events.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
  return events;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sseStream(
  pieces: string[],
  options: { delayMs?: number; onCancel?: () => void } = {},
): Response {
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (const piece of pieces) {
          if (options.delayMs) await sleep(options.delayMs);
          if (cancelled) return;
          controller.enqueue(encoder.encode(piece));
        }
        if (!cancelled) controller.close();
      } catch {
        // 下游取消后 controller 可能已关闭。
      }
    },
    cancel() {
      cancelled = true;
      options.onCancel?.();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}
