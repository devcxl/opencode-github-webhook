import { afterEach, describe, expect, test } from "bun:test";
import { BudgetMeter, type BudgetLimits } from "./budget.ts";
import { anthropicEvents, openAiEvents, PRICES, sleep, sseStream as sseResponse } from "./fixtures.ts";
import { startModelProxy, type ProxyEvent, type RunningProxy } from "./proxy.ts";
import { costUsd, type PriceTable } from "./usage.ts";

const GENEROUS_LIMITS: BudgetLimits = {
  perJobUsd: 1,
  perJobTokens: 1_000_000,
  dailyUsd: 10,
  dailyTokens: 10_000_000,
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function track<T extends { stop(): Promise<void> }>(resource: T): T {
  cleanups.push(() => resource.stop());
  return resource;
}

interface CapturedRequest {
  path: string;
  headers: Headers;
  body: Record<string, unknown>;
}

interface MockUpstream {
  url: string;
  requests: CapturedRequest[];
  stop(): Promise<void>;
}

function startMock(handler: (req: CapturedRequest) => Response | Promise<Response>): MockUpstream {
  const requests: CapturedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = await req.json();
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        // 测试里的 mock 上游都收 JSON。
      }
      const captured: CapturedRequest = { path: url.pathname, headers: req.headers, body };
      requests.push(captured);
      return handler(captured);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    stop: async () => {
      await server.stop(true);
    },
  };
}

function splitText(text: string, size: number): string[] {
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size));
  return parts;
}

function createHarness(
  handler: (req: CapturedRequest) => Response | Promise<Response>,
  options: { limits?: BudgetLimits; prices?: PriceTable } = {},
): { mock: MockUpstream; proxy: RunningProxy; meter: BudgetMeter; events: ProxyEvent[] } {
  const events: ProxyEvent[] = [];
  const mock = track(startMock(handler));
  const meter = new BudgetMeter(options.limits ?? GENEROUS_LIMITS);
  const proxy = track(
    startModelProxy({
      upstreamBaseUrl: mock.url,
      meter,
      prices: options.prices ?? PRICES,
      onEvent: (event) => events.push(event),
    }),
  );
  return { mock, proxy, meter, events };
}

async function postOpenAI(
  proxy: RunningProxy,
  jobId: string,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return fetch(`${proxy.url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer test-key",
      "x-ghw-job-id": jobId,
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      stream: true,
      messages: [{ role: "user", content: "Say hello" }],
      ...body,
    }),
  });
}

async function postAnthropic(
  proxy: RunningProxy,
  jobId: string,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return fetch(`${proxy.url}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": "test-key",
      "anthropic-version": "2023-06-01",
      "x-ghw-job-id": jobId,
    },
    body: JSON.stringify({
      model: "claude-3-5-sonnet-20241022",
      stream: true,
      max_tokens: 64,
      messages: [{ role: "user", content: "Say hi" }],
      ...body,
    }),
  });
}

function usageEvents(events: ProxyEvent[]): Array<Extract<ProxyEvent, { type: "usage" }>> {
  return events.filter((event): event is Extract<ProxyEvent, { type: "usage" }> => event.type === "usage");
}

describe("modelProxy 原型：OpenAI 兼容流式 usage", () => {
  test("注入 stream_options.include_usage，解析最后 chunk usage 并按缓存价计费", async () => {
    const { mock, proxy, meter, events } = createHarness(() =>
      // 打散成不规则网络分片，验证跨 chunk 的 SSE 行缓冲。
      sseResponse(splitText(openAiEvents().join(""), 41)),
    );

    const res = await postOpenAI(proxy, "job-openai-1", {
      stream_options: { include_usage: false },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Hello");
    expect(text).toContain("data: [DONE]");

    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]!.body.stream_options).toEqual({ include_usage: true });
    expect(mock.requests[0]!.headers.get("x-ghw-job-id")).toBeNull();
    expect(mock.requests[0]!.headers.get("authorization")).toBe("Bearer test-key");

    const requestEvent = events.find((event) => event.type === "request");
    expect(requestEvent).toMatchObject({
      type: "request",
      jobId: "job-openai-1",
      protocol: "openai",
      stream: true,
      injectedIncludeUsage: true,
    });

    const charges = usageEvents(events);
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({
      stage: "openai_usage_chunk",
      estimated: false,
      usage: {
        inputTokens: 1000, // prompt_tokens 1200 - cached 200
        outputTokens: 300,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
        reasoningTokens: 50,
      },
    });
    expect(charges[0]!.costUsd).toBeCloseTo(0.000345, 9);
    expect(charges[0]!.verdict.allowed).toBe(true);

    const { job, daily } = meter.snapshot("job-openai-1");
    expect(job).toMatchObject({
      tokens: 1500,
      inputTokens: 1000,
      outputTokens: 300,
      cacheReadTokens: 200,
      reasoningTokens: 50,
      estimated: false,
    });
    expect(job.usd).toBeCloseTo(0.000345, 9);
    expect(daily.usd).toBeCloseTo(0.000345, 9);
    expect(events.some((event) => event.type === "degraded")).toBe(false);
  });

  test("per-job 超预算：中断当前流，下一次同一 job 请求返回 429 且不再打上游", async () => {
    const { mock, proxy, meter, events } = createHarness(
      () => sseResponse(openAiEvents(), { delayMs: 8 }),
      {
        limits: {
          perJobUsd: 0.0001,
          perJobTokens: 1_000_000,
          dailyUsd: 10,
          dailyTokens: 10_000_000,
        },
      },
    );

    const first = await postOpenAI(proxy, "job-openai-over");
    expect(first.status).toBe(200);
    const text = await first.text();
    expect(text).toContain("Hello");
    expect(text).not.toContain("[DONE]");

    const aborted = events.find((event) => event.type === "budget_aborted");
    expect(aborted).toMatchObject({ stage: "stream" });
    if (aborted?.type === "budget_aborted") {
      expect(aborted.verdict.tripped).toBe("per-job-usd");
    }
    const { job } = meter.snapshot("job-openai-over");
    expect(job.usd).toBeCloseTo(0.000345, 9);
    expect(job.tokens).toBe(1500);

    const second = await postOpenAI(proxy, "job-openai-over");
    expect(second.status).toBe(429);
    const body = (await second.json()) as { error: { type: string; code: string } };
    expect(body.error.type).toBe("budget_exceeded");
    expect(body.error.code).toBe("per-job-usd");
    expect(mock.requests).toHaveLength(1);
    expect(events.some((event) => event.type === "budget_blocked")).toBe(true);
  });

  test("daily 预算跨 job 熔断：一个 job 耗尽日额度后另一个 job 返回 429", async () => {
    const { mock, proxy, events } = createHarness(() => sseResponse(openAiEvents()), {
      limits: {
        perJobUsd: 10,
        perJobTokens: 1_000_000,
        dailyUsd: 0.0002,
        dailyTokens: 10_000_000,
      },
    });

    const first = await postOpenAI(proxy, "job-daily-a");
    expect(first.status).toBe(200);
    await first.text();
    const charges = usageEvents(events);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.verdict.tripped).toBe("daily-usd");
    expect(events.some((event) => event.type === "budget_aborted")).toBe(true);

    const second = await postOpenAI(proxy, "job-daily-b");
    expect(second.status).toBe(429);
    const body = (await second.json()) as { error: { code: string } };
    expect(body.error.code).toBe("daily-usd");
    expect(mock.requests).toHaveLength(1);
  });

  test("provider 不返回 usage：降级估算 token，标记 estimated 并照常计费", async () => {
    const prompt = "a".repeat(40); // 估算 10 input tokens
    const { mock, proxy, meter, events } = createHarness(() =>
      sseResponse(openAiEvents({ includeUsage: false })),
    );

    const res = await postOpenAI(proxy, "job-openai-estimate", {
      messages: [{ role: "user", content: prompt }],
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("[DONE]");

    // 代理仍应向上游注入 include_usage，即使该 provider 忽略了它。
    expect(mock.requests[0]!.body.stream_options).toEqual({ include_usage: true });

    const degraded = events.find((event) => event.type === "degraded");
    expect(degraded).toMatchObject({ reason: "usage-missing" });
    const charges = usageEvents(events);
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({
      estimated: true,
      stage: "estimated",
      usage: { inputTokens: 10, outputTokens: 3 },
    });
    const expectedUsd = (10 * 0.15 + 3 * 0.6) / 1_000_000;
    expect(charges[0]!.costUsd).toBeCloseTo(expectedUsd, 12);

    const { job } = meter.snapshot("job-openai-estimate");
    expect(job).toMatchObject({ tokens: 13, inputTokens: 10, outputTokens: 3, estimated: true });
    expect(job.usd).toBeCloseTo(expectedUsd, 12);
  });

  test("未知模型价格：只记 token（USD=0），由 token 上限触发熔断", async () => {
    const { mock, proxy, meter, events } = createHarness(
      () => sseResponse(openAiEvents({ model: "mystery-model" }), { delayMs: 4 }),
      {
        limits: {
          perJobUsd: 10,
          perJobTokens: 1000,
          dailyUsd: 10,
          dailyTokens: 10_000_000,
        },
      },
    );

    const first = await postOpenAI(proxy, "job-unknown-price", { model: "mystery-model" });
    expect(first.status).toBe(200);
    await first.text();

    expect(events.find((event) => event.type === "degraded")).toMatchObject({
      reason: "pricing-missing",
    });
    const charges = usageEvents(events);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.costUsd).toBe(0);
    expect(charges[0]!.estimated).toBe(false);
    expect(charges[0]!.verdict.tripped).toBe("per-job-tokens");
    expect(events.some((event) => event.type === "budget_aborted")).toBe(true);

    const { job } = meter.snapshot("job-unknown-price");
    expect(job).toMatchObject({ usd: 0, tokens: 1500, estimated: false });

    const second = await postOpenAI(proxy, "job-unknown-price", { model: "mystery-model" });
    expect(second.status).toBe(429);
    const body = (await second.json()) as { error: { code: string } };
    expect(body.error.code).toBe("per-job-tokens");
    expect(mock.requests).toHaveLength(1);
  });
});

describe("modelProxy 原型：Anthropic 流式 usage", () => {
  test("message_start 到达即实时累加；message_delta 的累计 output 不重复相加", async () => {
    const events = anthropicEvents();
    const firstEvent = events[0]!;
    const restEvents = events.slice(1);
    const encoder = new TextEncoder();
    let releaseRest!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRest = resolve;
    });

    const { mock, proxy, meter, events: proxyEvents } = createHarness(() => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(firstEvent));
          await gate;
          for (const event of restEvents) controller.enqueue(encoder.encode(event));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const res = await postAnthropic(proxy, "job-anthropic-rt");
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";

    const firstRead = await reader.read();
    expect(firstRead.done).toBe(false);
    received += decoder.decode(firstRead.value, { stream: true });

    // 上游仍卡在 content 之前：此时只收到 message_start，预算应已实时累加。
    const midpoint = meter.snapshot("job-anthropic-rt");
    expect(midpoint.job).toMatchObject({
      inputTokens: 1000,
      cacheReadTokens: 5000,
      cacheWriteTokens: 200,
      outputTokens: 1,
      tokens: 6201,
      estimated: false,
    });
    expect(midpoint.job.usd).toBeCloseTo((1000 * 3 + 5000 * 0.3 + 200 * 3.75 + 1 * 15) / 1_000_000, 12);

    releaseRest();
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      received += decoder.decode(next.value, { stream: true });
    }
    received += decoder.decode();
    expect(received).toContain("message_stop");
    expect(mock.requests).toHaveLength(1);

    const charges = usageEvents(proxyEvents);
    expect(charges.map((charge) => charge.stage)).toEqual(["message_start", "message_delta"]);
    expect(charges[0]!.usage.outputTokens).toBe(1);
    expect(charges[1]!.usage.outputTokens).toBe(399); // 400 累计 - 已记的 1

    const final = meter.snapshot("job-anthropic-rt").job;
    expect(final).toMatchObject({
      inputTokens: 1000,
      cacheReadTokens: 5000,
      cacheWriteTokens: 200,
      outputTokens: 400,
      tokens: 6600,
      estimated: false,
    });
    expect(final.usd).toBeCloseTo((1000 * 3 + 5000 * 0.3 + 200 * 3.75 + 400 * 15) / 1_000_000, 12);
    expect(proxyEvents.some((event) => event.type === "degraded")).toBe(false);
    expect(proxyEvents.some((event) => event.type === "budget_aborted")).toBe(false);
  });

  test("message_start 即超预算：立即中断上游流与下游转发", async () => {
    let upstreamCancelled = false;
    const { mock, proxy, meter, events } = createHarness(
      () =>
        sseResponse(anthropicEvents(), {
          delayMs: 12,
          onCancel: () => {
            upstreamCancelled = true;
          },
        }),
      {
        limits: {
          perJobUsd: 0.002,
          perJobTokens: 1_000_000,
          dailyUsd: 10,
          dailyTokens: 10_000_000,
        },
      },
    );

    const res = await postAnthropic(proxy, "job-anthropic-abort");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe(""); // message_start 触发熔断，未向下游转发任何 chunk

    await sleep(40);
    expect(upstreamCancelled).toBe(true);

    const aborted = events.find((event) => event.type === "budget_aborted");
    expect(aborted).toMatchObject({ stage: "stream" });
    if (aborted?.type === "budget_aborted") {
      expect(aborted.verdict.tripped).toBe("per-job-usd");
    }
    const { job } = meter.snapshot("job-anthropic-abort");
    expect(job).toMatchObject({
      inputTokens: 1000,
      cacheReadTokens: 5000,
      cacheWriteTokens: 200,
      outputTokens: 1,
      estimated: false,
    });

    const second = await postAnthropic(proxy, "job-anthropic-abort");
    expect(second.status).toBe(429);
    expect(mock.requests).toHaveLength(1);
  });

  test("Anthropic 流缺少 usage 事件：降级估算并标记 estimated", async () => {
    const prompt = "b".repeat(20); // 5 input tokens
    const { proxy, meter, events } = createHarness(() =>
      sseResponse(
        anthropicEvents({
          includeMessageStart: false,
          includeMessageDelta: false,
          text: "0123456789", // 3 output tokens
        }),
      ),
    );

    const res = await postAnthropic(proxy, "job-anthropic-estimate", {
      system: prompt,
      messages: [{ role: "user", content: "" }],
    });
    expect(res.status).toBe(200);
    await res.text();

    expect(events.find((event) => event.type === "degraded")).toMatchObject({
      reason: "usage-missing",
    });
    const charges = usageEvents(events);
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({
      estimated: true,
      stage: "estimated",
      usage: { inputTokens: 5, outputTokens: 3 },
    });
    const expectedUsd = (5 * 3 + 3 * 15) / 1_000_000;
    const { job } = meter.snapshot("job-anthropic-estimate");
    expect(job).toMatchObject({ tokens: 8, inputTokens: 5, outputTokens: 3, estimated: true });
    expect(job.usd).toBeCloseTo(expectedUsd, 12);
    expect(job.usd).toBeCloseTo(costUsd({ inputTokens: 5, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, PRICES["claude-3-5-sonnet-20241022"]!), 12);
  });
});
