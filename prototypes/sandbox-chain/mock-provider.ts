export type MockMode = "read" | "write" | "shell" | "slow";

export interface MockProviderRequestRecord {
  index: number;
  model: string;
  mode: MockMode;
  roles: string[];
  sawToolResult: boolean;
  toolResult?: string;
  aborted: boolean;
  completed: boolean;
  startedAt: number;
  endedAt?: number;
}

export interface MockProviderHandle {
  url: string;
  port: number;
  requests: MockProviderRequestRecord[];
  stop(): Promise<void>;
}

interface ChatMessage {
  role?: string;
  content?: unknown;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") return contentText(messages[i]?.content).toLowerCase();
  }
  return "";
}

function detectMode(model: string, promptText: string): MockMode {
  if (promptText.includes("slow_test") || model.includes("slow")) return "slow";
  if (promptText.includes("write_test") || model.includes("write")) return "write";
  if (promptText.includes("shell_test") || model.includes("shell")) return "shell";
  return "read";
}

function toolCallForMode(mode: MockMode): { name: string; arguments: Record<string, unknown> } | undefined {
  if (mode === "read") return { name: "read", arguments: { path: "/workspace/README.md" } };
  if (mode === "write") {
    return {
      name: "write",
      arguments: { path: "/workspace/agent-out.txt", content: "written-by-agent\n" },
    };
  }
  if (mode === "shell") {
    return {
      name: "shell",
      arguments: { command: "echo shell-ok > /workspace/shell-out.txt" },
    };
  }
  return undefined;
}

/**
 * 可编排的 OpenAI 兼容 SSE mock provider（宿主回环）：
 * - prompt 含 READ_TEST（默认）：第一轮 tool_call read /workspace/README.md，第二轮回显工具结果；
 * - WRITE_TEST：tool_call write /workspace/agent-out.txt；
 * - SHELL_TEST：tool_call shell 写 /workspace/shell-out.txt；
 * - SLOW_TEST：持续约 slowDurationMs 的慢速文本流，用于验证事件流与 interrupt；
 * 同时记录上游连接是否被取消（aborted）与是否完整结束（completed）。
 */
export function startMockProvider(
  options: { slowDurationMs?: number; chunkMs?: number } = {},
): MockProviderHandle {
  const slowDurationMs = options.slowDurationMs ?? 15_000;
  const chunkMs = options.chunkMs ?? 120;
  const requests: MockProviderRequestRecord[] = [];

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
      };
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const toolMessages = messages.filter((m) => m.role === "tool");
      const sawToolResult = toolMessages.length > 0;
      const toolResult = sawToolResult ? contentText(toolMessages.at(-1)?.content) : undefined;
      const model = body.model ?? "mock-model";
      const mode = detectMode(model, lastUserText(messages));
      const index = requests.length;
      const record: MockProviderRequestRecord = {
        index,
        model,
        mode,
        roles: messages.map((m) => String(m.role ?? "")),
        sawToolResult,
        ...(toolResult === undefined ? {} : { toolResult }),
        aborted: false,
        completed: false,
        startedAt: Date.now(),
      };
      requests.push(record);

      const encoder = new TextEncoder();
      const base = { id: `chatcmpl-probe-${index}`, object: "chat.completion.chunk", created: 1, model };
      const frame = (obj: unknown) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);
      const done = encoder.encode("data: [DONE]\n\n");

      if (mode === "slow" && !sawToolResult) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let cancelled = false;
            const cancel = () => {
              cancelled = true;
              record.aborted = true;
              record.endedAt = Date.now();
            };
            req.signal.addEventListener("abort", cancel, { once: true });
            void (async () => {
              try {
                controller.enqueue(
                  frame({
                    ...base,
                    choices: [
                      {
                        index: 0,
                        delta: { role: "assistant", content: "slow-start " },
                        finish_reason: null,
                      },
                    ],
                  }),
                );
                const ticks = Math.max(1, Math.ceil(slowDurationMs / chunkMs));
                for (let tick = 0; tick < ticks; tick += 1) {
                  await sleep(chunkMs);
                  if (cancelled || req.signal.aborted) return;
                  controller.enqueue(
                    frame({
                      ...base,
                      choices: [
                        { index: 0, delta: { content: `tick${tick} ` }, finish_reason: null },
                      ],
                    }),
                  );
                }
                if (cancelled || req.signal.aborted) return;
                controller.enqueue(
                  frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
                );
                controller.enqueue(
                  frame({
                    ...base,
                    choices: [],
                    usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 },
                  }),
                );
                controller.enqueue(done);
                controller.close();
                record.completed = true;
                record.endedAt = Date.now();
              } catch {
                record.aborted = true;
                record.endedAt = Date.now();
              }
            })();
          },
          cancel() {
            record.aborted = true;
            if (!record.endedAt) record.endedAt = Date.now();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
        });
      }

      const chunks: Uint8Array[] = [];
      const send = (obj: unknown) => chunks.push(frame(obj));
      if (!sawToolResult) {
        const tool = toolCallForMode(mode);
        if (tool) {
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
                      id: `call_${mode}_1`,
                      type: "function",
                      function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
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
          send({
            ...base,
            choices: [
              { index: 0, delta: { role: "assistant", content: "bare reply" }, finish_reason: null },
            ],
          });
          send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
          send({
            ...base,
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        }
      } else {
        const snippet = (toolResult ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
        send({
          ...base,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: `Tool result: ${snippet}` },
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
      chunks.push(done);
      const all = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        all.set(chunk, offset);
        offset += chunk.length;
      }
      record.completed = true;
      record.endedAt = Date.now();
      return new Response(all, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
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
