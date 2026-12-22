export interface MockUpstreamRequest {
  index: number;
  model: string;
  roles: string[];
  sawToolResult: boolean;
  toolResult?: string;
}

export interface MockUpstreamHandle {
  url: string;
  port: number;
  requests: MockUpstreamRequest[];
  stop(): Promise<void>;
}

interface ChatMessage {
  role?: string;
  content?: unknown;
  tool_calls?: unknown;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "object" && block !== null && "text" in block) {
          return typeof (block as { text?: unknown }).text === "string"
            ? (block as { text: string }).text
            : "";
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

/**
 * 宿主侧 mock 上游：OpenAI 兼容 SSE。
 * 第一轮要求 opencode 调用 read 工具读取 `readPath`，第二轮把工具结果回显成最终回答。
 * 使用量是固定的 100/20 + 200/10，便于断言 modelProxy 采集到非 0 流式 usage。
 */
export function startMockUpstream(options: { readPath?: string } = {}): MockUpstreamHandle {
  const readPath = options.readPath ?? "/workspace/README.md";
  const requests: MockUpstreamRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method !== "POST" || !new URL(req.url).pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      const body = (await req.json()) as {
        model?: string;
        messages?: ChatMessage[];
        stream?: boolean;
        stream_options?: { include_usage?: boolean };
      };
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const toolMessages = messages.filter((m) => m.role === "tool");
      const sawToolResult = toolMessages.length > 0;
      const toolResult = sawToolResult ? contentText(toolMessages.at(-1)?.content) : undefined;
      const index = requests.length;
      requests.push({
        index,
        model: body.model ?? "unknown",
        roles: messages.map((m) => String(m.role ?? "")),
        sawToolResult,
        ...(toolResult === undefined ? {} : { toolResult }),
      });

      const model = body.model ?? "mock-model";
      const encoder = new TextEncoder();
      const events: string[] = [];
      const send = (obj: unknown) => events.push(`data: ${JSON.stringify(obj)}\n\n`);
      const base = { id: `chatcmpl-sandbox-${index}`, object: "chat.completion.chunk", created: 1, model };
      if (!sawToolResult) {
        send({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_read_1",
                    type: "function",
                    function: { name: "read", arguments: JSON.stringify({ path: readPath }) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
        send({
          ...base,
          choices: [],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        });
      } else {
        const snippet = (toolResult ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
        send({
          ...base,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: `Read complete: ${snippet}` },
              finish_reason: null,
            },
          ],
        });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        send({
          ...base,
          choices: [],
          usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 },
        });
      }
      events.push("data: [DONE]\n\n");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(events.join("")));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port ?? 0,
    requests,
    stop: async () => {
      await server.stop(true);
    },
  };
}
