# modelProxy 流式 usage 与预算熔断原型（#68）

> 非生产代码，仅用于验证 `docs/redesign.md` §5.3 / §10 中 modelProxy 的流式 usage 采集与预算熔断链路，未接入 daemon / 插件入口。

## 验证内容

- OpenAI 兼容 Chat Completions：自动向流式请求注入 `stream_options.include_usage = true`，解析最后一个带 `usage` 的 chunk（也兼容 usage 挂在 finish chunk 上的 provider）。
- Anthropic Messages：汇总 `message_start` 的 input / cache_creation / cache_read 与 `message_delta` 的累计 `output_tokens`（替换而不是相加）。
- 统一归一成 `inputTokens / outputTokens / cacheReadTokens / cacheWriteTokens / reasoningTokens`，按可配置 USD/百万 token 价格表计费。
- 实时累加 per-job 与 daily 双口径（token + USD）；预检超限返回 429，流中触发时取消上游并断开下游。
- usage 不可得时降级：按字符数粗估 token 并标 `estimated`；价格未知时 USD 记 0 但 token 上限仍生效。

## 文件

| 文件 | 作用 |
| --- | --- |
| `usage.ts` | usage 归一、OpenAI/Anthropic 解析、USD 计价、降级估算 |
| `budget.ts` | 内存版 per-job / daily 预算计量器 |
| `sse.ts` | 增量 SSE 解析（按行缓冲，跨网络分片） |
| `proxy.ts` | 最小 HTTP 代理（Bun.serve + fetch 上游），流式转发与熔断 |
| `fixtures.ts` | 模拟真实 OpenAI / Anthropic SSE 响应与示例价格 |
| `demo.ts` | 可执行演示脚本（正常计费 / 预算中断+429 / 缺失 usage 降级） |
| `model-proxy-usage.test.ts` | 集成测试（真实本地 HTTP，mock 上游） |

## 运行

```bash
# 集成测试（真实本地 HTTP + mock 上游 SSE）
bun test prototypes/model-proxy-usage/model-proxy-usage.test.ts

# 可执行演示，打印实时事件、快照与熔断结果
bun run prototypes/model-proxy-usage/demo.ts

# 原型类型检查
./node_modules/.bin/tsc --noEmit -p prototypes/model-proxy-usage/tsconfig.json
```

结论与实测输出见 `docs/research/2026-12-22-model-proxy-stream-usage.md`。
