# modelProxy 流式 usage 与预算熔断原型验证

- 日期：2026-12-22
- 关联：Wayfinder issue #68（P0 原型）；上游决策 #62；设计基线 `docs/redesign.md` §5.3、§7、§10
- 原型位置：`prototypes/model-proxy-usage/`（非生产代码，未接入 daemon / 插件入口）
- 环境：Manjaro Linux，Bun 1.3.13，TypeScript 7.0.2（`tsc --noEmit`）
- 证据分级：【已验证事实】= 本机实际运行输出；【未验证/存疑】= 仅有协议文档或推理，尚未实测

## 0. 结论

**P0 流式 usage 采集与预算熔断在原型级通过。**

| 验证项 | 结果 | 证据 |
| --- | --- | --- |
| OpenAI 兼容流式自动注入 `stream_options.include_usage` | ✅ | mock 上游收到的请求体为 `stream_options:{include_usage:true}`，即使客户端传 `false` |
| 解析 OpenAI 最后 chunk usage 并正确去重 cached / reasoning | ✅ | `prompt_tokens=1200, cached=200, completion=300` 归一为 `in=1000, cacheRead=200, out=300`，总 token 1500，USD 0.000345 |
| Anthropic `message_start` + `message_delta` 汇总 | ✅ | `in=1000, cacheWrite=200, cacheRead=5000, message_delta out=400` 最终 token 6600、USD 0.01125；`message_start` 的占位 `output_tokens=1` 不重复累计 |
| 实时累加（不等流结束） | ✅ | Anthropic 上游在 `message_start` 后暂停时，客户端收到首块时预算快照已记入 6201 tokens / USD 0.005265 |
| 超预算触发中断 / 429 | ✅ | preflight 返回 429 且不再请求上游；Anthropic 流中在 `message_delta` 越限时立即取消上游并截断下游；同 job 重试 429；daily 跨 job 同样 429 |
| 无法拿到 usage 时的降级 | ✅ | 流结束仍无 usage 时按 4 字符 ≈ 1 token 估算并标记 `estimated=true`；未知模型价格时 USD=0 但 token 上限仍触发熔断 |
| 不影响现有生产入口 | ✅ | 原型独立目录；根 `bun test` 仍全绿；未改 `src/`、`package.json`、根 `tsconfig.json` |

**残余前提**：本轮按 issue 要求用本地 mock 上游模拟真实 SSE 响应，**未调用真实付费 provider**（当前环境没有对应模型凭据）；真实 provider 的“usage 非 0”冒烟验证仍需在有凭据时补一次。协议结论来自公开的 OpenAI Chat Completions / Anthropic Messages 流格式，字段差异见 §3。

## 1. 可复现步骤与实际输出

```bash
cd /home/devcxl/Projects/OpenCodePlugins/opencode-github-webhook

# 1) 原型集成测试（真实本地 HTTP，mock 上游 SSE）
bun test prototypes/model-proxy-usage/model-proxy-usage.test.ts
# 结果：8 pass / 0 fail，83 expect() calls，[已验证事实]

# 2) 全仓回归与类型检查
bun test
# 结果：309 pass / 0 fail，32 files（包含本原型测试文件），[已验证事实]
bun run typecheck
# 结果：tsc --noEmit 无输出，[已验证事实]

# 3) 原型单独类型检查
./node_modules/.bin/tsc --noEmit -p prototypes/model-proxy-usage/tsconfig.json
# 结果：无输出，[已验证事实]

# 4) 可执行演示（mock 上游每 12ms 发一个 SSE 事件）
bun run prototypes/model-proxy-usage/demo.ts
```

演示脚本实测输出（节选，完整输出见命令 stdout）：

```text
== 1. 正常流式计费（预算充足） ==
[normal] +    9ms request job=job-openai-ok protocol=openai model=gpt-4o-mini stream=true injectedIncludeUsage=true
[normal] +   65ms usage   job=job-openai-ok stage=openai_usage_chunk in=1000 out=300 cacheRead=200 cacheWrite=0 reasoning=50 costUsd=0.00034500 estimated=false allowed=true
[normal] openai response status=200 forwardedBytes=874 hasDone=true
[normal] snapshot(job-openai-ok)={"job":{"usd":0.000345,"tokens":1500,"inputTokens":1000,"outputTokens":300,"cacheReadTokens":200,"cacheWriteTokens":0,"reasoningTokens":50,"estimated":false},"daily":{"usd":0.000345,"tokens":1500,"estimated":false}}
[normal] +   79ms request job=job-anthropic-ok protocol=anthropic model=claude-3-5-sonnet-20241022 stream=true injectedIncludeUsage=false
[normal] +   92ms usage   job=job-anthropic-ok stage=message_start in=1000 out=1 cacheRead=5000 cacheWrite=200 reasoning=0 costUsd=0.00526500 estimated=false allowed=true
[normal] +  129ms usage   job=job-anthropic-ok stage=message_delta in=0 out=399 cacheRead=0 cacheWrite=0 reasoning=0 costUsd=0.00598500 estimated=false allowed=true
[normal] anthropic response status=200 forwardedBytes=753 hasStop=true
[normal] snapshot(job-anthropic-ok)={"job":{"usd":0.01125,"tokens":6600,"inputTokens":1000,"outputTokens":400,"cacheReadTokens":5000,"cacheWriteTokens":200,"reasoningTokens":0,"estimated":false},"daily":{"usd":0.011595,"tokens":8100,"estimated":false}}

== 2. 预算熔断（perJobUsd=0.008） ==
[breaker] +  144ms request job=job-anthropic-abort protocol=anthropic model=claude-3-5-sonnet-20241022 stream=true injectedIncludeUsage=false
[breaker] +  157ms usage   job=job-anthropic-abort stage=message_start in=1000 out=1 cacheRead=5000 cacheWrite=200 reasoning=0 costUsd=0.00526500 estimated=false allowed=true
[breaker] +  195ms usage   job=job-anthropic-abort stage=message_delta in=0 out=399 cacheRead=0 cacheWrite=0 reasoning=0 costUsd=0.00598500 estimated=false allowed=false tripped=per-job-usd
[breaker] +  195ms aborted job=job-anthropic-abort stage=stream tripped=per-job-usd jobUsd=0.01125000 jobTokens=6600
[breaker] first response status=200 forwardedBytes=563 hasText=true hasStop=false
[breaker] snapshot(job-anthropic-abort)={"job":{"usd":0.01125,"tokens":6600,"inputTokens":1000,"outputTokens":400,"cacheReadTokens":5000,"cacheWriteTokens":200,"reasoningTokens":0,"estimated":false},"daily":{"usd":0.01125,"tokens":6600,"estimated":false}}
[breaker] +  196ms blocked job=job-anthropic-abort tripped=per-job-usd jobUsd=0.01125000 dailyUsd=0.01125000
[breaker] retry status=429 body={"error":{"type":"budget_exceeded","code":"per-job-usd","message":"预算超限：per-job-usd"},...} upstreamCallsForTwoRequests=1

== 3. 缺失 usage 降级（gpt-4o-mini-no-usage 忽略 stream_options） ==
[degrade] +  197ms request job=job-no-usage protocol=openai model=gpt-4o-mini-no-usage stream=true injectedIncludeUsage=true
[degrade] +  247ms degrade job=job-no-usage reason=usage-missing chargedIn=14 chargedOut=3
[degrade] +  247ms usage   job=job-no-usage stage=estimated in=14 out=3 cacheRead=0 cacheWrite=0 reasoning=0 costUsd=0.00000390 estimated=true allowed=true
[degrade] response status=200 forwardedBytes=606 hasDone=true
[degrade] snapshot(job-no-usage)={"job":{"usd":0.0000039,"tokens":17,"inputTokens":14,"outputTokens":3,"cacheReadTokens":0,"cacheWriteTokens":0,"reasoningTokens":0,"estimated":true},"daily":{"usd":0.0000039,"tokens":17,"estimated":true}}
```

测试还覆盖了演示脚本未展示的两点：

- **daily 跨 job 熔断**：job A 消耗 0.000345 USD 达到 `dailyUsd=0.0002` 后，job B 请求返回 429 `daily-usd`，上游只收到 1 次请求。
- **Anthropic `message_start` 立即超限**：首个事件即越限时，下游收到 0 字节、上游流 `cancel` 回调被触发，随后同 job 请求 429。
- **Anthropic 缺失 usage 事件**：只有 content delta、没有 `message_start/message_delta` 时，按估算补齐 token 并标 `estimated=true`。
- **未知模型价格**：`mystery-model` 的 usage 照常解析（token 1500），USD 记 0，`degraded:pricing-missing`，触发 `per-job-tokens` 熔断与后续 429。

## 2. 原型行为说明

1. **OpenAI 兼容**：`POST /v1/chat/completions` 且 `stream:true` 时，代理合并请求体 `stream_options` 并强制 `include_usage:true`；遍历 SSE `data:` chunk，遇到非空 `usage` 只记一次（兼容 `choices:[]` 独立 usage chunk，也兼容 usage 挂在 finish chunk 上）。
2. **Anthropic**：`POST /v1/messages` 的 SSE 事件：
   - `message_start.message.usage`：`input_tokens` 记为未缓存输入，`cache_creation_input_tokens` 记为 cacheWrite，`cache_read_input_tokens` 记为 cacheRead，`output_tokens` 先按当前值记账（通常为 1）。
   - `message_delta.usage.output_tokens` 是**累计值**，只补记 `新累计 - 已记账` 的差值；因此最终 output 不会变成 400+1。
   - 每次 token 增量到达后立刻按价格表计费并检查预算。
3. **预算判定**：per-job 使用 `>`（`job.usd > perJobUsd` / `job.tokens > perJobTokens`），daily 使用 `>=`（对齐现有 `session-run.ts` 的“今日已用达到日上限即拒绝”语义）。优先级：per-job-usd → per-job-tokens → daily-usd → daily-tokens。
4. **中断语义**：
   - 请求开始前越限：返回 HTTP **429** JSON（`error.type=budget_exceeded`，`error.code=<tripped>`），不调用上游。
   - 流已经开始后越限：响应头/部分内容已发出，无法再改状态码；代理立即取消读取上游（`reader.cancel()` + `AbortController.abort()`）、**不转发触发越限的 chunk**，并关闭下游流。随后该 job/全局的新请求返回 429。
5. **SSE 分片**：按行缓冲解析，测试把 OpenAI SSE 以 41 字符不规则切分跨网络 chunk，仍能正确解析最后 usage。忽略 `:` 心跳注释与 `data: [DONE]`。

## 3. 不同 provider 的字段差异与归一

| 维度 | OpenAI 兼容 Chat Completions | Anthropic Messages | 归一处理 |
| --- | --- | --- | --- |
| 触发 usage 的方式 | 流式需请求带 `stream_options.include_usage: true` | 默认每个流都带 usage 事件 | OpenAI 由代理注入；无需客户端配合 |
| usage 出现位置 | 最后一个 chunk（通常 `choices:[]`）；有些兼容实现挂在 finish chunk | `message_start` 给输入/缓存/初始输出，`message_delta` 给最终输出 | 每个 chunk/事件都检查，不依赖固定 chunk 序号 |
| 输入字段 | `prompt_tokens`（含缓存命中） | `input_tokens`（不含 cache 字段） | 统一为 `inputTokens`（未缓存） |
| 缓存字段 | `prompt_tokens_details.cached_tokens`（`prompt_tokens` 的子集） | `cache_read_input_tokens`、`cache_creation_input_tokens`（与 `input_tokens` 并列） | OpenAI：`input = prompt - cached`, `cacheRead = cached`；Anthropic：分别填 `cacheRead` / `cacheWrite` |
| 输出字段 | `completion_tokens`（含 `completion_tokens_details.reasoning_tokens`） | `message_delta.usage.output_tokens` 为累计值 | 统一为 `outputTokens`；reasoning 仅观测不额外计费；Anthropic 用差值补记 |
| 缺 total 字段 | 有些兼容 provider 只给 prompt/completion 或省略 total | 无 `total_tokens` 字段 | 自行计算 `input+cacheRead+cacheWrite+output`，不信任 `total_tokens` |
| 缓存计价 | 命中缓存通常折扣 | 缓存写入溢价 / 缓存读取折扣 | 价格表支持 `cacheReadUsdPerMillion` / `cacheWriteUsdPerMillion`，缺省按 input 价 |
| 非流式 | JSON 响应顶层 `usage` | JSON 响应顶层 `usage` | 原型附带解析（未做专项测试） |

差异带来的实现约束：
- **不能假设 OpenAI 最后一个 chunk 一定是 `[DONE]` 之前唯一的 chunk**：usage 可能出现在 finish chunk 或独立空 choices chunk，解析器按“任意 chunk 带非空 usage 且只记一次”实现。
- **不能假设 OpenAI 兼容 provider 都支持 `include_usage`**：需要降级路径（§5）。
- **Anthropic 不能把 `message_start` 与 `message_delta` 的 output 相加**：`message_delta` 是累计值。
- **价格表必须按模型精确匹配**：原型按请求 `model` → 响应 `model` 依次查表；若 provider 返回带日期后缀的模型名而请求用别名，容易查不到，从而只记 token、USD=0（有 `degraded:pricing-missing` 事件与 token 上限兜底）。

## 4. 预算熔断的实际表现与限制

- **429 只在“新请求预检”和非流式响应完成时能作为 HTTP 状态返回**；流式响应一旦发出 200 响应头，流中越限只能**断开连接**（客户端会看到流提前结束）。演示中 `first response status=200 ... hasText=true hasStop=false` 即为此现象。
- **OpenAI Chat Completions 的 usage 在流末尾才到**：因此 OpenAI 兼容流在生成过程中无法提前知道 output token，只能：
  - 在最后 usage chunk 到达时记账并截断后续 chunk/阻断下一次请求；
  - 若需生成中断，需要配合 Anthropic 这种早到 usage、或输出估算周期检查、或请求侧 `max_tokens` 约束。
- Anthropic 的 `message_start` 能立刻拿到完整输入/缓存 token，`message_delta` 能拿到输出 token；演示中 `perJobUsd=0.008` 在 `message_delta` 越限时截断了流。
- 超预算被记为一次完整 usage 记账，不因中断而丢弃，避免低估账单；该 job 之后不可继续发请求（设计上预算中止不重试）。

## 5. 无法拿到 usage 时的降级行为

| 场景 | 原型行为 | 事件/标记 |
| --- | --- | --- |
| OpenAI provider 忽略 `include_usage`，流结束无 usage | 用请求 prompt 文本与已转发 content delta 按 `ceil(chars/4)` 粗估 input/output token；按模型价格估算 USD | `degraded{reason:"usage-missing"}` + `usage{stage:"estimated", estimated:true}`；快照 `estimated=true` |
| Anthropic 流没有 `message_start`（或缺少 `message_delta`） | 同上；若已收到部分事件，只补记估算值与已记账的差额 | 同上，`estimated=true` |
| 模型不在价格表（价格未知） | usage/token 照常累计，USD 记 0；不阻断请求，除非 token 上限触发 | `degraded{reason:"pricing-missing"}`；快照 `usd=0`，token 上限仍可熔断 |
| 非流式响应无 usage | 转发响应并记录 `degraded`，原型不做估算 | `degraded{reason:"non-stream-usage-missing"}` |
| 上游 HTTP 非 2xx / 无法连接 | 原样透传状态或返回 502，不记 usage | `upstream_error` |

降级设计的取舍：
- **不让缺失 usage 静默计 0**：否则 provider 只要不返回 usage 就能绕过预算。当前选择“估算并标记”，预算仍会收紧；代价是估算不精确。
- **`estimated` 标记必须传到上层**（日志/任务事件），便于在 #62 决定生产策略是“估算兜底”还是“对不支持 usage 的 provider fail-fast/禁用”。
- 估算器目前是 4 字符 ≈ 1 token 的粗糙规则，对中文、代码、长 JSON 偏差更大；生产应替换为更贴近实际 tokenizer 的估算，或优先要求 provider 支持 usage。

## 6. 残余风险与未验证项

1. **【未验证】真实 provider 冒烟**：本轮只有 mock SSE，未调用真实 OpenAI/Anthropic 兼容接口；真实请求的 `usage` 非 0、provider 对 `stream_options` 的兼容行为、以及部分 OpenAI 兼容网关（DeepSeek/OpenRouter 等）的字段变体需在有凭据时做一次冒烟（`#62` 会把必选 provider 范围定死）。
2. **【已知限制】OpenAI 流末尾才有 usage**：无法在生成中途阻止超预算；生产需要设计兜底（周期性估算、max_tokens、会话轮询 interrupt 或接受“后一次请求 429”）。设计文档中“超限立即 429 并断开”对流式应理解为：预检 429 + 流中越限断开 + 后续请求 429。
3. **【已知限制】流中越限后下游只能看到流被关闭，拿不到 429 状态码**；上游客户端可能将其视为网络中断/流解析错误。生产可在流内注入一个错误事件或由 daemon 记录/通知，需要和 opencode client 的错误处理对齐。
4. **【已知限制】降级估算误差**：4 字符/token 对中文、代码不准确；若生产采用估算兜底，应校准估算器并保留 `estimated` 审计。
5. **【已知限制】预算状态仅内存单进程**：原型 `BudgetMeter` 不持久化、不跨进程共享，也不处理 UTC 跨天清零；生产 daemon 需要把 per-job/daily 记账放进 SQLite（可复用现有 `budget` 表思路）并保证并发安全。
6. **【范围外】OpenAI Responses API、Gemini、Ollama/llama.cpp 原生协议**未在原型覆盖；由 #62 决定是否纳入 modelProxy 或配置阶段 fail-fast。
7. **【范围外】非流式 usage 的测试覆盖**：原型实现了基础 JSON usage 解析，但本轮测试重点在流式链路。

## 7. 对 P1 与 #62 的输入

- 建议直接复用原型中的归一结构（`Usage` 五槽位）与预算判定语义（per-job `>` / daily `>=`、USD + token 双口径）。
- `#62` 需要拍板的点：
  1. OpenAI 兼容 provider 必须支持 `stream_options.include_usage` 吗，还是允许缺省降级估算？
  2. 缓存/推理 token 的计费归属（原型：reasoning 是 output 子集不重复计费；缓存按单独单价）。
  3. 不在适配范围的 provider 是否启动时 fail-fast。
  4. 降级策略：`estimate`（当前原型）还是 `fail-closed`/拒绝请求。
- 生产实现必须把 `modelProxy` 的计费结果写入 daemon 的持久化预算表，并保留“会话轮询兜底”。
