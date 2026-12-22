// 可复现演示：本地 mock 上游模拟真实 OpenAI / Anthropic SSE 流，
// 经原型 modelProxy 转发，打印实时 usage 累加、预算中断/429 与缺失 usage 降级。
import { anthropicEvents, openAiEvents, PRICES, sleep, sseStream } from "./fixtures.ts";
import { BudgetMeter, type BudgetLimits } from "./budget.ts";
import { startModelProxy, type ProxyEvent } from "./proxy.ts";

const startedAt = Date.now();

function logEvent(label: string, event: ProxyEvent): void {
  const elapsed = String(Date.now() - startedAt).padStart(5, " ");
  switch (event.type) {
    case "request":
      console.log(
        `${label} +${elapsed}ms request job=${event.jobId} protocol=${event.protocol} model=${event.model} stream=${event.stream} injectedIncludeUsage=${event.injectedIncludeUsage}`,
      );
      break;
    case "usage": {
      const u = event.usage;
      console.log(
        `${label} +${elapsed}ms usage   job=${event.jobId} stage=${event.stage} in=${u.inputTokens} out=${u.outputTokens} cacheRead=${u.cacheReadTokens} cacheWrite=${u.cacheWriteTokens} reasoning=${u.reasoningTokens} costUsd=${event.costUsd.toFixed(8)} estimated=${event.estimated} allowed=${event.verdict.allowed}${event.verdict.tripped ? ` tripped=${event.verdict.tripped}` : ""}`,
      );
      break;
    }
    case "degraded":
      console.log(
        `${label} +${elapsed}ms degrade job=${event.jobId} reason=${event.reason}${event.chargedUsage ? ` chargedIn=${event.chargedUsage.inputTokens} chargedOut=${event.chargedUsage.outputTokens}` : ""}`,
      );
      break;
    case "budget_blocked":
      console.log(
        `${label} +${elapsed}ms blocked job=${event.jobId} tripped=${event.verdict.tripped} jobUsd=${event.verdict.jobSpend.usd.toFixed(8)} dailyUsd=${event.verdict.dailySpend.usd.toFixed(8)}`,
      );
      break;
    case "budget_aborted":
      console.log(
        `${label} +${elapsed}ms aborted job=${event.jobId} stage=${event.stage} tripped=${event.verdict.tripped} jobUsd=${event.verdict.jobSpend.usd.toFixed(8)} jobTokens=${event.verdict.jobSpend.tokens}`,
      );
      break;
    case "upstream_error":
      console.log(`${label} +${elapsed}ms upstream_error job=${event.jobId} ${event.message}`);
      break;
  }
}

function formatSnapshot(meter: BudgetMeter, jobId: string): string {
  const { job, daily } = meter.snapshot(jobId);
  return JSON.stringify({
    job: {
      usd: Number(job.usd.toFixed(8)),
      tokens: job.tokens,
      inputTokens: job.inputTokens,
      outputTokens: job.outputTokens,
      cacheReadTokens: job.cacheReadTokens,
      cacheWriteTokens: job.cacheWriteTokens,
      reasoningTokens: job.reasoningTokens,
      estimated: job.estimated,
    },
    daily: { usd: Number(daily.usd.toFixed(8)), tokens: daily.tokens, estimated: daily.estimated },
  });
}

let upstreamRequests = 0;
const upstream = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    upstreamRequests += 1;
    const url = new URL(req.url);
    const body = (await req.json()) as { model?: string; stream_options?: { include_usage?: boolean } };
    const model = body.model ?? "gpt-4o-mini";
    if (url.pathname === "/v1/chat/completions") {
      const includeUsage = model !== "gpt-4o-mini-no-usage";
      const events = openAiEvents({ model, includeUsage });
      return sseStream(events, { delayMs: 12 });
    }
    if (url.pathname === "/v1/messages") {
      return sseStream(anthropicEvents(), { delayMs: 12 });
    }
    return new Response("not found", { status: 404 });
  },
});

try {
  const upstreamBaseUrl = `http://127.0.0.1:${upstream.port}`;

  // 1) 正常计费：OpenAI 自动注入 include_usage 并解析最后一个 chunk；Anthropic 汇总两个事件。
  console.log("\n== 1. 正常流式计费（预算充足） ==");
  const generous: BudgetLimits = {
    perJobUsd: 1,
    perJobTokens: 1_000_000,
    dailyUsd: 10,
    dailyTokens: 10_000_000,
  };
  const meter1 = new BudgetMeter(generous);
  const proxy1 = startModelProxy({
    upstreamBaseUrl,
    meter: meter1,
    prices: PRICES,
    onEvent: (event) => logEvent("[normal]", event),
  });
  try {
    const openaiRes = await fetch(`${proxy1.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer demo-key", "x-ghw-job-id": "job-openai-ok" },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        stream: true,
        messages: [{ role: "user", content: "Say hello in two words." }],
      }),
    });
    const openaiText = await openaiRes.text();
    console.log(`[normal] openai response status=${openaiRes.status} forwardedBytes=${openaiText.length} hasDone=${openaiText.includes("[DONE]")}`);
    console.log(`[normal] snapshot(job-openai-ok)=${formatSnapshot(meter1, "job-openai-ok")}`);

    const anthropicRes = await fetch(`${proxy1.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "demo-key", "anthropic-version": "2023-06-01", "x-ghw-job-id": "job-anthropic-ok" },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        stream: true,
        max_tokens: 64,
        messages: [{ role: "user", content: "Say hi" }],
      }),
    });
    const anthropicText = await anthropicRes.text();
    console.log(`[normal] anthropic response status=${anthropicRes.status} forwardedBytes=${anthropicText.length} hasStop=${anthropicText.includes("message_stop")}`);
    console.log(`[normal] snapshot(job-anthropic-ok)=${formatSnapshot(meter1, "job-anthropic-ok")}`);
  } finally {
    await proxy1.stop();
  }

  // 2) 预算熔断：per-job 0.008 USD；Anthropic message_start 后继续，message_delta 累计后超限 → 中断；重试 → 429。
  console.log("\n== 2. 预算熔断（perJobUsd=0.008） ==");
  const tight: BudgetLimits = {
    perJobUsd: 0.008,
    perJobTokens: 1_000_000,
    dailyUsd: 0.02,
    dailyTokens: 10_000_000,
  };
  const meter2 = new BudgetMeter(tight);
  const proxy2 = startModelProxy({
    upstreamBaseUrl,
    meter: meter2,
    prices: PRICES,
    onEvent: (event) => logEvent("[breaker]", event),
  });
  try {
    const before = upstreamRequests;
    const first = await fetch(`${proxy2.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "demo-key", "anthropic-version": "2023-06-01", "x-ghw-job-id": "job-anthropic-abort" },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        stream: true,
        max_tokens: 64,
        messages: [{ role: "user", content: "Say hi" }],
      }),
    });
    const firstText = await first.text();
    console.log(
      `[breaker] first response status=${first.status} forwardedBytes=${firstText.length} hasText=${firstText.includes("Hi there")} hasStop=${firstText.includes("message_stop")}`,
    );
    console.log(`[breaker] snapshot(job-anthropic-abort)=${formatSnapshot(meter2, "job-anthropic-abort")}`);

    const retry = await fetch(`${proxy2.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "demo-key", "anthropic-version": "2023-06-01", "x-ghw-job-id": "job-anthropic-abort" },
      body: JSON.stringify({
        model: "claude-3-5-sonnet-20241022",
        stream: true,
        max_tokens: 64,
        messages: [{ role: "user", content: "Say hi" }],
      }),
    });
    console.log(
      `[breaker] retry status=${retry.status} body=${await retry.text()} upstreamCallsForTwoRequests=${upstreamRequests - before}`,
    );
  } finally {
    await proxy2.stop();
  }

  // 3) 降级：provider 忽略 include_usage，流结束仍无 usage → 按字符数估算并标记 estimated。
  console.log("\n== 3. 缺失 usage 降级（gpt-4o-mini-no-usage 忽略 stream_options） ==");
  const meter3 = new BudgetMeter(generous);
  const proxy3 = startModelProxy({
    upstreamBaseUrl,
    meter: meter3,
    prices: PRICES,
    onEvent: (event) => logEvent("[degrade]", event),
  });
  try {
    const prompt = "Please explain the budget breaker in one short sentence.";
    const res = await fetch(`${proxy3.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer demo-key", "x-ghw-job-id": "job-no-usage" },
      body: JSON.stringify({
        model: "gpt-4o-mini-no-usage",
        stream: true,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const text = await res.text();
    console.log(`[degrade] response status=${res.status} forwardedBytes=${text.length} hasDone=${text.includes("[DONE]")}`);
    console.log(`[degrade] promptChars=${prompt.length} (估算 inputTokens=${Math.ceil(prompt.length / 4)})`);
    console.log(`[degrade] snapshot(job-no-usage)=${formatSnapshot(meter3, "job-no-usage")}`);
  } finally {
    await proxy3.stop();
  }

  await sleep(10);
  console.log(`\n[done] mock upstream totalRequests=${upstreamRequests}`);
} finally {
  await upstream.stop(true);
}
