import { BudgetMeter, type BudgetVerdict } from "./budget.ts";
import { SseParser, type SseEvent } from "./sse.ts";
import {
  AnthropicUsageAccumulator,
  addUsage,
  costUsd,
  emptyUsage,
  estimateUsage as defaultEstimateUsage,
  parseAnthropicUsage,
  parseOpenAIUsage,
  subtractUsage,
  totalTokens,
  type ModelPrice,
  type PriceTable,
  type Usage,
} from "./usage.ts";

export type Protocol = "openai" | "anthropic";

export type UsageStage = "openai_usage_chunk" | "message_start" | "message_delta" | "estimated" | "non_stream";

export type ProxyEvent =
  | {
      type: "request";
      jobId: string;
      protocol: Protocol;
      model: string;
      stream: boolean;
      injectedIncludeUsage: boolean;
    }
  | {
      type: "usage";
      jobId: string;
      protocol: Protocol;
      model: string;
      usage: Usage;
      cumulative: Usage;
      costUsd: number;
      estimated: boolean;
      stage: UsageStage;
      verdict: BudgetVerdict;
    }
  | {
      type: "degraded";
      jobId: string;
      protocol: Protocol;
      model: string;
      reason: "usage-missing" | "pricing-missing" | "non-stream-usage-missing";
      estimatedUsage?: Usage;
      chargedUsage?: Usage;
    }
  | { type: "budget_blocked"; jobId: string; protocol: Protocol; model: string; verdict: BudgetVerdict }
  | {
      type: "budget_aborted";
      jobId: string;
      protocol: Protocol;
      model: string;
      stage: "stream" | "finalize" | "non_stream";
      verdict: BudgetVerdict;
    }
  | { type: "upstream_error"; jobId: string; protocol: Protocol; model: string; status?: number; message: string };

export interface ModelProxyOptions {
  upstreamBaseUrl: string;
  meter: BudgetMeter;
  /** USD/百万 token 价格表；缺省时 USD 记 0，但 token 上限仍然生效。 */
  prices?: PriceTable;
  onEvent?: (event: ProxyEvent) => void;
  /** 降级估算器接缝，默认 4 字符 ≈ 1 token。 */
  estimateUsage?: (inputText: string, outputText: string) => Usage;
}

export interface RunningProxy {
  url: string;
  port: number;
  stop(): Promise<void>;
}

interface StreamState {
  jobId: string;
  protocol: Protocol;
  model: string;
  promptText: string;
  meter: BudgetMeter;
  prices: PriceTable;
  onEvent?: (event: ProxyEvent) => void;
  estimateUsage: (inputText: string, outputText: string) => Usage;
  responseModel?: string;
  outputText: string;
  accounted: Usage;
  pricingMissingWarned: boolean;
  openaiUsageSeen: boolean;
  anthropic: AnthropicUsageAccumulator;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function emit(onEvent: ModelProxyOptions["onEvent"], event: ProxyEvent): void {
  try {
    onEvent?.(event);
  } catch {
    // 观测回调失败不应影响代理转发与预算状态。
  }
}

function forwardedHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  return headers;
}

function extractMessages(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  const parts: string[] = [];
  for (const item of messages) {
    const msg = asRecord(item);
    const content = msg?.content;
    if (typeof content === "string") {
      parts.push(content);
      continue;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        const record = asRecord(block);
        if (typeof record?.text === "string") parts.push(record.text);
        else if (typeof record?.content === "string") parts.push(record.content);
      }
    }
  }
  return parts.join("\n");
}

function extractPromptText(protocol: Protocol, body: Record<string, unknown>): string {
  if (protocol === "openai") return extractMessages(body.messages);
  const parts: string[] = [];
  const system = body.system;
  if (typeof system === "string") parts.push(system);
  else if (Array.isArray(system)) {
    for (const block of system) {
      const record = asRecord(block);
      if (typeof record?.text === "string") parts.push(record.text);
    }
  }
  const messages = extractMessages(body.messages);
  if (messages) parts.push(messages);
  return parts.join("\n");
}

function displayModel(state: StreamState): string {
  return state.responseModel ?? state.model;
}

function lookupPrice(state: StreamState): ModelPrice | undefined {
  for (const name of [state.model, state.responseModel]) {
    if (!name) continue;
    const price = state.prices[name];
    if (price) return price;
  }
  return undefined;
}

function chargeUsage(
  state: StreamState,
  usage: Usage,
  options: { estimated: boolean; stage: UsageStage },
): BudgetVerdict | null {
  if (totalTokens(usage) === 0) return null;
  const price = lookupPrice(state);
  let usd = 0;
  if (price) {
    usd = costUsd(usage, price);
  } else if (!state.pricingMissingWarned) {
    state.pricingMissingWarned = true;
    emit(state.onEvent, {
      type: "degraded",
      jobId: state.jobId,
      protocol: state.protocol,
      model: displayModel(state),
      reason: "pricing-missing",
    });
  }

  const verdict = state.meter.record(state.jobId, usage, usd, { estimated: options.estimated });
  state.accounted = addUsage(state.accounted, usage);
  emit(state.onEvent, {
    type: "usage",
    jobId: state.jobId,
    protocol: state.protocol,
    model: displayModel(state),
    usage,
    cumulative: { ...state.accounted },
    costUsd: usd,
    estimated: options.estimated,
    stage: options.stage,
    verdict,
  });
  return verdict;
}

function degradeEstimate(state: StreamState): BudgetVerdict | null {
  const estimate = state.estimateUsage(state.promptText, state.outputText);
  const delta = subtractUsage(estimate, state.accounted);
  emit(state.onEvent, {
    type: "degraded",
    jobId: state.jobId,
    protocol: state.protocol,
    model: displayModel(state),
    reason: "usage-missing",
    estimatedUsage: estimate,
    chargedUsage: delta,
  });
  if (totalTokens(delta) === 0) return null;
  return chargeUsage(state, delta, { estimated: true, stage: "estimated" });
}

function processSseEvent(state: StreamState, sseEvent: SseEvent): BudgetVerdict | null {
  const data = sseEvent.data.trim();
  if (!data || data === "[DONE]") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  const obj = asRecord(parsed);
  if (!obj) return null;

  if (state.protocol === "openai") {
    if (typeof obj.model === "string") state.responseModel = obj.model;
    const choices = Array.isArray(obj.choices) ? obj.choices : [];
    for (const choice of choices) {
      const choiceRecord = asRecord(choice);
      const delta = asRecord(choiceRecord?.delta);
      if (typeof delta?.content === "string") state.outputText += delta.content;
    }
    if (obj.usage !== null && obj.usage !== undefined) {
      const usage = parseOpenAIUsage(obj.usage);
      if (usage && !state.openaiUsageSeen) {
        state.openaiUsageSeen = true;
        const verdict = chargeUsage(state, usage, { estimated: false, stage: "openai_usage_chunk" });
        if (verdict && !verdict.allowed) return verdict;
      }
    }
    return null;
  }

  if (obj.type === "message_start") {
    const message = asRecord(obj.message);
    if (typeof message?.model === "string") state.responseModel = message.model;
  }
  if (obj.type === "content_block_delta") {
    const delta = asRecord(obj.delta);
    if (delta?.type === "text_delta" && typeof delta.text === "string") state.outputText += delta.text;
  }
  const update = state.anthropic.handleEvent(obj);
  if (update && totalTokens(update.delta) > 0) {
    const verdict = chargeUsage(state, update.delta, { estimated: false, stage: update.type });
    if (verdict && !verdict.allowed) return verdict;
  }
  return null;
}

function processEvents(state: StreamState, events: SseEvent[]): BudgetVerdict | null {
  for (const event of events) {
    const breach = processSseEvent(state, event);
    if (breach) return breach;
  }
  return null;
}

function handleStream(
  upstreamRes: Response,
  fetchAbort: AbortController,
  state: StreamState,
): Response {
  const body = upstreamRes.body;
  if (!body) {
    emit(state.onEvent, {
      type: "upstream_error",
      jobId: state.jobId,
      protocol: state.protocol,
      model: displayModel(state),
      status: upstreamRes.status,
      message: "upstream response has no body",
    });
    return jsonResponse({ error: { type: "upstream_error", message: "upstream response has no body" } }, 502);
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();

  const stream = new ReadableStream<Uint8Array>({
    async start(streamController) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          streamController.close();
        } catch {
          // 下游可能已取消。
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          const breach = processEvents(state, parser.push(text));
          if (breach) {
            emit(state.onEvent, {
              type: "budget_aborted",
              jobId: state.jobId,
              protocol: state.protocol,
              model: displayModel(state),
              stage: "stream",
              verdict: breach,
            });
            void reader.cancel().catch(() => {});
            fetchAbort.abort();
            close();
            return;
          }
          streamController.enqueue(value);
        }

        const decoderTail = decoder.decode();
        if (decoderTail) {
          const breach = processEvents(state, parser.push(decoderTail));
          if (breach) {
            emit(state.onEvent, {
              type: "budget_aborted",
              jobId: state.jobId,
              protocol: state.protocol,
              model: displayModel(state),
              stage: "stream",
              verdict: breach,
            });
            close();
            return;
          }
        }
        const flushedBreach = processEvents(state, parser.flush());
        if (flushedBreach) {
          emit(state.onEvent, {
            type: "budget_aborted",
            jobId: state.jobId,
            protocol: state.protocol,
            model: displayModel(state),
            stage: "stream",
            verdict: flushedBreach,
          });
          close();
          return;
        }

        const missingUsage =
          state.protocol === "openai" ? !state.openaiUsageSeen : !state.anthropic.finished;
        if (missingUsage) {
          const verdict = degradeEstimate(state);
          if (verdict && !verdict.allowed) {
            emit(state.onEvent, {
              type: "budget_aborted",
              jobId: state.jobId,
              protocol: state.protocol,
              model: displayModel(state),
              stage: "finalize",
              verdict,
            });
          }
        }
        close();
      } catch (error) {
        if (!closed) {
          closed = true;
          try {
            streamController.error(error);
          } catch {
            // 下游已取消。
          }
        }
        void reader.cancel().catch(() => {});
      }
    },
    cancel() {
      void reader.cancel().catch(() => {});
      fetchAbort.abort();
    },
  });

  return new Response(stream, {
    status: upstreamRes.status,
    headers: forwardedHeaders(upstreamRes.headers),
  });
}

async function handleNonStream(upstreamRes: Response, state: StreamState): Promise<Response> {
  const headers = forwardedHeaders(upstreamRes.headers);
  const text = await upstreamRes.text();
  if (!upstreamRes.ok) {
    emit(state.onEvent, {
      type: "upstream_error",
      jobId: state.jobId,
      protocol: state.protocol,
      model: displayModel(state),
      status: upstreamRes.status,
      message: text.slice(0, 200),
    });
    return new Response(text, { status: upstreamRes.status, headers });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const obj = asRecord(parsed);
  if (obj && typeof obj.model === "string") state.responseModel = obj.model;
  const usage =
    obj && state.protocol === "openai"
      ? parseOpenAIUsage(obj.usage)
      : obj
        ? parseAnthropicUsage(obj.usage)
        : null;

  if (usage) {
    const verdict = chargeUsage(state, usage, { estimated: false, stage: "non_stream" });
    if (verdict && !verdict.allowed) {
      emit(state.onEvent, {
        type: "budget_aborted",
        jobId: state.jobId,
        protocol: state.protocol,
        model: displayModel(state),
        stage: "non_stream",
        verdict,
      });
      return jsonResponse(
        {
          error: { type: "budget_exceeded", code: verdict.tripped, message: `预算超限：${verdict.tripped}` },
          budget: { job: verdict.jobSpend, daily: verdict.dailySpend },
        },
        429,
      );
    }
  } else {
    emit(state.onEvent, {
      type: "degraded",
      jobId: state.jobId,
      protocol: state.protocol,
      model: displayModel(state),
      reason: "non-stream-usage-missing",
    });
  }
  return new Response(text, { status: upstreamRes.status, headers });
}

/** 供其它传输层（例如 #69 沙箱链路的 UDS 监听）复用的纯请求处理器。 */
export async function handleModelProxyRequest(req: Request, options: ModelProxyOptions): Promise<Response> {
  if (req.method !== "POST") {
    return jsonResponse({ error: { type: "method_not_allowed", message: "only POST is supported" } }, 405);
  }
  const url = new URL(req.url);
  const protocol: Protocol | null =
    url.pathname === "/v1/chat/completions"
      ? "openai"
      : url.pathname === "/v1/messages"
        ? "anthropic"
        : null;
  if (!protocol) {
    return jsonResponse(
      { error: { type: "not_found", message: `unsupported path: ${url.pathname}` } },
      404,
    );
  }

  const jobId = req.headers.get("x-ghw-job-id")?.trim() || "default";
  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonResponse({ error: { type: "invalid_request", message: "body must be JSON" } }, 400);
  }
  const body = asRecord(rawBody);
  if (!body) {
    return jsonResponse({ error: { type: "invalid_request", message: "body must be a JSON object" } }, 400);
  }

  const model = typeof body.model === "string" ? body.model : "unknown";
  const stream = body.stream === true;

  const preflight = options.meter.preflight(jobId);
  if (!preflight.allowed) {
    emit(options.onEvent, {
      type: "budget_blocked",
      jobId,
      protocol,
      model,
      verdict: preflight,
    });
    return jsonResponse(
      {
        error: {
          type: "budget_exceeded",
          code: preflight.tripped,
          message: `预算超限：${preflight.tripped}`,
        },
        budget: { job: preflight.jobSpend, daily: preflight.dailySpend },
      },
      429,
    );
  }

  let requestBody: Record<string, unknown> = body;
  let injectedIncludeUsage = false;
  if (protocol === "openai" && stream) {
    const existing = asRecord(body.stream_options);
    if (existing?.include_usage !== true) injectedIncludeUsage = true;
    requestBody = {
      ...body,
      stream_options: { ...(existing ?? {}), include_usage: true },
    };
  }

  emit(options.onEvent, {
    type: "request",
    jobId,
    protocol,
    model,
    stream,
    injectedIncludeUsage,
  });

  const upstreamUrl = `${options.upstreamBaseUrl.replace(/\/$/, "")}${url.pathname}${url.search}`;
  const headers = new Headers();
  req.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === "host" ||
      lower === "content-length" ||
      lower === "connection" ||
      lower === "accept-encoding" ||
      lower === "x-ghw-job-id"
    ) {
      return;
    }
    headers.set(key, value);
  });
  headers.set("content-type", "application/json");

  const state: StreamState = {
    jobId,
    protocol,
    model,
    promptText: extractPromptText(protocol, requestBody),
    meter: options.meter,
    prices: options.prices ?? {},
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    estimateUsage: options.estimateUsage ?? defaultEstimateUsage,
    outputText: "",
    accounted: emptyUsage(),
    pricingMissingWarned: false,
    openaiUsageSeen: false,
    anthropic: new AnthropicUsageAccumulator(),
  };

  const fetchAbort = new AbortController();
  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(upstreamUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody),
      signal: fetchAbort.signal,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emit(options.onEvent, {
      type: "upstream_error",
      jobId,
      protocol,
      model,
      message,
    });
    return jsonResponse({ error: { type: "upstream_unreachable", message } }, 502);
  }

  if (!stream) return handleNonStream(upstreamRes, state);

  if (!upstreamRes.ok) {
    emit(options.onEvent, {
      type: "upstream_error",
      jobId,
      protocol,
      model,
      status: upstreamRes.status,
      message: "upstream returned non-2xx",
    });
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: forwardedHeaders(upstreamRes.headers),
    });
  }

  return handleStream(upstreamRes, fetchAbort, state);
}

export function startModelProxy(options: ModelProxyOptions): RunningProxy {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => handleModelProxyRequest(req, options),
  });
  const port = server.port ?? 0;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    stop: async () => {
      await server.stop(true);
    },
  };
}
