# opencode v2.6.4 临时 server 与 @opencode/client 2.0.30 行为探针（#66 跟进）

- 日期：2026-12-22
- 关联：issue #66（opencode v2 临时 server 在沙箱内运行与 SDK 驱动方式）；承接 #69 沙箱链路原型
- 原型位置：`prototypes/sandbox-chain/sdk-probe.ts` + `mock-provider.ts` + `sdk-probe-demo.ts` + `sdk-probe.test.ts`（非生产代码，未接入 daemon / 生产 `src/`）
- 环境：真实 Docker `ghw-sandbox-p0:local`（`node:22-bookworm` + opencode v2.6.4），容器 `--network none`、非 root uid 1000、只读根、UDS modelProxy + UDS 控制桥；宿主 Bun 1.3.13、`@opencode/client` 2.0.30、本地可编排 mock provider（无真实模型凭据）
- 证据分级：【运行时已验证】= 真实容器实际运行输出；【源码核对】= `node_modules/@opencode/client` 2.0.30 源码/类型；【未验证】= 无凭据或环境限制

## 0. 结论摘要

| #66 待验证项 | 结论 | 证据 |
| --- | --- | --- |
| 事件订阅 `event.subscribe` | ✅ `client.event.subscribe({signal,onActivity})` 返回 `AsyncIterable<V2Event>`；首事件 `server.connected`；事件公共字段 `id/created/type/data`，多数持久事件带 `location` 与 `durable:{aggregateID,seq,version}` | 探针一次运行收到 **322** 个事件、23 种类型；见 §2 |
| SSE 心跳 | ✅ 服务端建立流后立即发送 `: heartbeat`，之后**每 15s** 发送注释心跳（实测首块 4ms，第二块 15005ms） | 16s 原始 SSE 读取输出；见 §2.3 |
| SSE 重连 | ⚠️ promise 客户端 **没有自动重连**：传输断开时迭代器以 `ClientError("Transport: The socket connection was closed unexpectedly...")` 结束；`autoReconnected=false`；手动重启控制桥并重新 `subscribe` 可恢复。**源码核对**：模块内含重连/看门狗逻辑的是 solid connection 包装（connectTimeout 2s、idleTimeout 45s、reconnectDelay 1s），promise `event.subscribe` 不使用它 | 运行时断开测试 + 源码 `rpc-runtime-frbwqjmf.js`/`rpc-runtime-ydhz1zrh.js` |
| 运行中 `session.interrupt` | ✅ `client.session.interrupt({sessionID})` 返回 `{interrupted:true}`；会话 `outcome="interrupted"`；上游慢流被取消（mock 记录 `aborted=true, completed=false`）；已输出文本保留 | 见 §2.4 |
| `session.wait` | ✅ 正确路径是 `POST /api/experimental/session/:id/wait`（client 2.0.30 已封装）：运行中阻塞，interrupt 后返回（HTTP 204）；`POST /api/session/:id/wait` 与 `/api/experimental/session/:id/interrupt` 均 404 | 见 §2.4 |
| `session.stats` / cost | ✅ 模型配置价格后 `session.get().cost` 非零：`cost=0.000063` USD，与 300 input / 30 output、$0.15/$0.60 每百万 token 完全一致；`client.session.stats({})` 走 `GET /api/experimental/session/stats` 返回 200，含 `cost/tokens/tools/models` | 见 §2.5 |
| 自定义 agents 注入 | ✅ 配置 `agents`（复数）可注入自定义 agent：`model:"mock/mock-model"` 解析为 `{id:"mock-model",providerID:"mock"}`；`hidden:false` 出现在 `/api/agent` 列表；`hidden:true` 不出现在列表但仍可通过 `session.create({agent})` 使用 | 见 §2.6 |
| agent / 会话级 permissions | ✅ agent 级 `permissions` 生效（禁用工具会从可用工具中移除，调用返回 `No tool named ...`）；会话级 permissions 可通过 `session.create({permissions})` 和 `session.update({sessionID,permissions})`（PATCH）设置，且按“后匹配覆盖前匹配”生效：会话 deny 可覆盖 build 默认 allow，会话 allow 可覆盖 agent deny。**关键坑：写工具受 action=`edit` 控制，不是 action=`write`** | 12 个场景矩阵，见 §2.6 |
| `/api/provider` 列表为空原因 | ✅ 是**启动竞态**：紧接 `/api/location` 就绪时列表仍为空（0 条）；约 275ms 后先出现内置 `opencode`，约 400ms 后配置注入的 `mock` provider 出现；等到 `mock` 出现后 `/api/provider` 返回 2 条（`opencode` + `mock`）、`/api/provider/mock` 返回 200、`/api/model` 返回 11 条（含 `mock/mock-model`），SDK `provider.list/get` 正常。配置 `providers` 可以注入 provider 列表 | 见 §2.7 |
| 真实 provider 端到端 | ⛔ 未做（环境无 provider 凭据）；仅验证 OpenAI 兼容 mock SSE 协议；真实 provider 认证头、长流、超时、错误分类仍需后续用真实 key 验证 | 见 §4 |

## 1. 可复现命令

```bash
cd /home/devcxl/Projects/OpenCodePlugins/opencode-github-webhook

# 原型测试：真实 Docker + 本地可编排 mock provider（约 11s）
bun test prototypes/sandbox-chain/sdk-probe.test.ts

# 可执行演示（默认心跳观察 3s）
bun run prototypes/sandbox-chain/sdk-probe-demo.ts

# 观察 15s 周期心跳（16s 内应看到 2 个 chunk：首块 server.connected+heartbeat，约 15s 后第二个 heartbeat）
GHW_PROBE_HEARTBEAT_MS=16000 bun run prototypes/sandbox-chain/sdk-probe-demo.ts

# 原型类型检查
./node_modules/.bin/tsc --noEmit -p prototypes/sandbox-chain/tsconfig.json
```

测试/演示核心输出（本次运行，节选）：

```text
[provider] rawList=200 len=2 get=200 modelLen=11 configProviders=mock error=none
[agents] ids=build,general,explore,compaction,title,summary,plan,gh-readonly,gh-edit-deny-only,gh-write-deny-only
[events] initialEvents=1 types=server.connected activity=1
[cost] outcome=succeeded cost=0.000063 tokens={"input":300,"output":30,"reasoning":0,"cache":{"read":0,"write":0}} sdkStats=ok
[permissions] agentRead: outcome=succeeded ... sdk-probe-fixture-66
[permissions] agentWriteDenied: outcome=succeeded fileExists=false text=... No tool named "write" ...
[permissions] agentShellDenied: outcome=succeeded fileExists=false text=... No tool named "shell" ...
[permissions] agentEditDenyOnly: outcome=succeeded fileExists=false ...
[permissions] agentWriteDenyOnly: outcome=succeeded fileExists=true ...
[permissions] sessionDenyWriteActionOnBuild: outcome=succeeded fileExists=true ...
[permissions] sessionDenyEditActionOnBuild: outcome=succeeded fileExists=false ...
[permissions] sessionUpdateDenyEditOnBuild: outcome=succeeded fileExists=false ...
[permissions] sessionDenyReadOnBuild: outcome=succeeded ... No tool named "read" ...
[permissions] sessionUpdateDenyReadOnBuild: outcome=succeeded ... No tool named "read" ...
[permissions] sessionAllowEditOverrideCreate: outcome=succeeded fileExists=true ...
[permissions] sessionAllowEditOverrideUpdate: outcome=succeeded fileExists=true ...
[interrupt] waitPending=true waitSettled=true waitError=no interrupt={"interrupted":true} outcome=interrupted aborted=true
[events] total=322 types=server.connected,session.created,...,session.execution.interrupted activity=97 error=none
[heartbeat] status=200 durationMs=16001 chunks=2 sawComment=true first=data: {"type":"server.connected"...}
[reconnect] firstAttempts=1:null@-ms,2:server.connected@3ms settledAfterKill=true error=yes autoReconnected=false bridgeRestored=true resubAttempts=1:server.connected@4ms
```

## 2. 实测结果与证据

### 2.1 事件订阅与事件字段【运行时已验证】

- 用法：`for await (const event of client.event.subscribe({ signal, onActivity }))`；`onActivity` 按每个 SSE chunk（含 `: heartbeat` 注释）触发；`signal` abort 后迭代器结束。
- 一次探针运行收集到 322 个事件、23 种事件类型：
  `server.connected, session.created, session.inbox.enqueued, session.execution.started, session.instructions.updated, session.inbox.delivered, session.step.started, session.step.first-token, session.tool.input.started, session.tool.input.ended, session.tool.called, session.step.streamed, session.tool.success, session.step.ended, session.usage.updated, session.text.started, session.text.delta, session.text.ended, session.execution.succeeded, session.tool.failed, session.permissions, session.step.failed, session.execution.interrupted`
- 字段结构（实测样本）：
  - `server.connected`: `{ id, type: "server.connected", data: { stream } }`
  - 会话/持久事件（如 `session.created`、`session.inbox.enqueued`、`session.execution.*`、`session.step.*`、`session.tool.*`、`session.text.*`）通常有 `{ id, created, type, location?: {directory}, data, durable?: { aggregateID, seq, version } }`；`session.instructions.updated` 还带 `metadata`。
  - `session.created.data`: `{ sessionID, slug, version, projectID, location, subpath, title, agent, model:{id,providerID} }`
  - `session.inbox.enqueued.data`: `{ inboxID, sessionID, item: { type:"user", payload:{text}, delivery } }`
  - `session.text.delta.data`: `{ sessionID, assistantMessageID, ordinal, delta }`
  - `session.tool.called.data`: `{ sessionID, assistantMessageID, id, input, executed }`；`session.tool.success.data` 含 `content/metadata/executed`；`session.tool.failed.data` 含 `error:{type,message}`
  - `session.usage.updated`（非 durable）: `{ sessionID, cost, tokens:{input,output,reasoning,cache:{read,write}} }`（实测第一条 usage 为 cost 2.7e-05 / tokens 100+20）
  - `session.execution.interrupted`: `{ id, created, type, data:{ sessionID, reason:"user" }, durable:{...} }`
  - `session.permissions`: `{ id, created, type, data:{ sessionID, permissions:[...] }, durable:{...} }`
- 事件用于等待完成/用量/中断观测均足够；`session.idle` 事件未出现在本次事件列表（完成状态从 `session.execution.succeeded`/`failed`/`interrupted` 与 `session.get().outcome` 获取）。

### 2.2 心跳【运行时已验证】

- 原始 `GET /api/event`（`text/event-stream`）读取 16001ms：
  - `t=4ms` 首个 chunk：`data: {"type":"server.connected","data":{"stream":"..."}}\n\n: heartbeat\n\n`
  - `t=15005ms` 第二个 chunk：`: heartbeat\n\n`
- 即：连接建立后立即有一个心跳注释，之后每 **15s** 发送 `: heartbeat` 注释心跳。`@opencode/client` 的 SSE 解析忽略注释但不阻塞后续 `data:` 事件，`onActivity` 会收到每次 chunk 活动。

### 2.3 断线与重连【运行时已验证 + 源码核对】

- promise client 实测：
  - `SIGKILL` 容器内控制桥（切断 UDS→opencode 连接）后，已建立的 `event.subscribe` 迭代器以 `ClientError { reason:"Transport", message:"The socket connection was closed unexpectedly..." }` 结束。
  - 断开后 `autoReconnected=false`（等待 400ms 无新事件），不会在后台自动重连。
  - 手动重启控制桥并重新创建订阅（新连接）后恢复，收到 `server.connected`（本次 4ms）。探针中观察到新订阅首事件偶发在 2.5s 内未到达、重试第 2 次成功的情况；用官方 solid connection 包装还是自建看门狗需生产侧决定。
- 源码核对（`@opencode/client@2.0.30`）：
  - promise 客户端 `event.subscribe` 的共享多路复用器（`dist/chunks/rpc-runtime-frbwqjmf.js` 的 `make7`）：流结束/抛错后 `stop(connection)` 并向订阅者分发完成/错误，**没有重试循环**；新订阅才会新建连接。
  - 带重连逻辑的是 `dist/chunks/rpc-runtime-ydhz1zrh.js` 的 `createClientConnection2`（solid 连接层）：`connectTimeout=2000ms`、`defaultIdleTimeout=45000ms`、`reconnectDelay=1000ms`，要求首事件必须是 `server.connected` 才认为连接成功，失败后按 1s 退避无限重试并触发重同步；**promise 客户端不使用它**。
- 结论：守护进程使用 `@opencode/client` promise 入口时，必须自己实现连接 watchdog（建议 ≥15s 心跳可判活，如 45s 无 chunk 判死）+ 重连（重新 subscribe、退避、重连后重新读取资源状态，不依赖事件快照）；不能依赖 SDK 自动重连。重连后应重新确认 session 状态/调用 `session.wait` 或轮询 `session.get()`。

### 2.4 wait 与 interrupt【运行时已验证】

- `session.wait`：`client.session.wait({sessionID})` 在运行中慢流会话上保持 pending（350ms 后仍未返回）；调用 interrupt 后，等待 Promise 在 359ms 内 resolve。对应 HTTP 为 `POST /api/experimental/session/:id/wait`（204）。查询的其他路径：`POST /api/session/:id/wait`、`GET /api/session/:id/wait`、`GET /api/experimental/session/:id/wait` 均为 404；`POST /api/experimental/session/:id/interrupt` 404（正确路径是 `/api/session/:id/interrupt`）。
- `session.interrupt`：`client.session.interrupt({ sessionID })` 返回 `{ interrupted: true }`；会话最终 `outcome="interrupted"`；mock 上游慢流记录 `aborted=true, completed=false`，说明中断沿代理链取消到上游；已收到的 assistant 文本保留（`slow-start tick0 tick1 ...`）。
- 用量注意：被中断的慢流会话 `tokens` 为 `{input:0, output:0}`、`cost:0`（mock 流被取消前未发 usage chunk）。计费/预算不能只依赖中断会话的最终 usage，仍需 modelProxy 流式累计与降级估算（#68/#69 已验证）。

### 2.5 session.stats 与 cost【运行时已验证】

- 模型配置加价格后（`cost: { input: 0.15, output: 0.6, cache: { read: 0.075, write: 0 } }`）：
  - `session.get({sessionID})`：`cost=0.000063`，`tokens={input:300, output:30, reasoning:0, cache:{read:0,write:0}}`；按价格计算 `(300*0.15 + 30*0.6)/1e6 = 0.000063`，精确匹配。
  - `client.session.stats({})`：成功返回 `{range, sessions, subagents, prompts, steps, tokens, cost:0.000063, tools:{mode,totals:{calls:1,succeeded:1,failed:0,unfinished:0}}, activeDays, streak, activity, models:[{model:{id:"mock-model",providerID:"mock",variant:"default"}, steps:2, tokens, cost:0.000063}]}`。
  - 原始路径：`GET /api/experimental/session/stats` 返回 200 `{data:...}`；`GET /api/session/:id/stats` 404；`GET /api/session/stats?sessionID=...` 返回 400（路由把 `stats` 当作 sessionID 解析）。
- 结论：**opencode 计算的非零 USD 可得**，前提是模型配置里提供 `cost`（否则 cost 为 0，如 #69 mock 未配价格）；模型无价格时使用 mock/modelProxy 侧计价或只依赖 token 口径。

### 2.6 自定义 agents 与会话级 permissions【运行时已验证】

- agent 注入：配置 `agents`（复数）中定义 `gh-readonly`（`model:"mock/mock-model"`，`mode:"all"`，`hidden:false`，含 `permissions`）。`/api/agent` 返回该 agent 且 `model` 已解析为 `{ id:"mock-model", providerID:"mock" }`，`permissions` 为默认规则 + 配置规则合并结果。`hidden:true` 的 agent 不出现在 `/api/agent` 列表，但 `session.create({agent:"gh-edit-deny-only"})` 仍可使用（探针验证）。
- agent 级 permissions（禁用工具从工具列表中移除，模型调用时报 `{"error":{"type":"tool.execution","message":"No tool named \"write\" is currently available..."}}`，不是阻塞在权限询问）：
  - deny `write` + `edit` + `shell`：read 成功（读到 fixture），写/壳工具不可用且目标文件不存在。
  - **关键发现：写工具受 action `edit` 控制，不是 `write`**：
    - 仅 deny `edit` 的 agent：写文件被阻止（`fileExists=false`）。
    - 仅 deny `write` 的 agent：写文件成功（`fileExists=true`）。
  - `shell` 工具由 action `shell` 控制。
- 会话级 permissions：
  - 设置方式均有运行时证据：`session.create({ permissions })` 与 `session.update({ sessionID, permissions })`（PATCH `/api/session/:id`）；`session.get().permissions` 会返回设置值，并发出 `session.permissions` 事件。
  - 覆盖语义（会话规则在 agent 规则之后求值，后匹配覆盖）：
    - build agent + 会话 deny `edit`（create 或 update）：写文件被阻止、文件不存在；
    - build agent + 会话 deny `read`（create 或 update）：read 工具不可用；
    - `gh-edit-deny-only` agent（agent 级 deny `edit`）+ 会话 allow `edit`（create 或 update）：写文件成功（覆盖 agent deny）。
    - 反例：会话 deny `write` 对写工具无效（文件仍创建，因 action 名是 `edit`）。
- 对 daemon 的建议：只读/implements 权限在 agent 配置与 session 权限双层声明，文件写/编辑类权限使用 `edit` 而不是 `write`；测试矩阵覆盖 action 名。

### 2.7 `/api/provider` 与 `/api/model` 为空的原因【运行时已验证】

- 现象与原因：`/api/location` 就绪（~230ms）后立即查询 `/api/provider?location[directory]=/workspace` 返回 `{"data":[]}`；轮询记录显示：
  - 刚就绪：`earlyProviderLength=0`
  - 就绪后约 **275ms**：provider 列表首次非空（先出现内置 `opencode`，此时 `mock` 尚未出现，`/api/provider/mock` 仍 404）
  - 就绪后约 **400ms**（容器启动后约 860ms）：配置注入的 `mock` 出现；此时 `/api/provider` 返回 2 条（`opencode` + `mock`，`mock` activation=`enabled`、settings 含 `baseURL=http://127.0.0.1:11434/v1/`、占位 `apiKey`），`/api/provider/mock` 返回 200，`/api/model` 返回 11 条（10 个内置 `opencode/*` + `mock/mock-model`）；SDK `provider.list/get` 与 `model.list` 一致。
- 结论：此前 `/api/provider` 为空不是配置注入失败，而是 **provider/model 目录异步初始化竞态**（与网络无关，`--network none` 下仍会在 ~0.4s 后出现）。使用 `/api/provider`、`/api/model` 前应轮询到非空/目标 provider 出现，不要仅以 `/api/location` 200 当作全部目录就绪。
- 另：`hidden:true` 的自定义 agent 不出现在 `/api/agent` 列表，但可被 session 使用。

## 3. 版本差异与锁版本建议

本次组合：opencode **v2.6.4** + `@opencode/client` **2.0.30**。实测兼容/差异：

| 接口 | 2.0.30 客户端行为 | v2.6.4 服务端实测 | 建议 |
| --- | --- | --- | --- |
| `server.info()` → `/api/server` | 存在 | **404**（#69 已发现） | 不作为就绪探测；用 `/api/location` 或 `session.get` |
| 就绪与目录 | `/api/location` 200 | `/api/location` 可用，但 provider/model 目录异步加载 | 就绪后轮询目标 provider/session 能力，不只看 location |
| `session.wait` | `POST /api/experimental/session/:id/wait` | **204 可用**（运行中阻塞，完成后返回） | 可用；但路径属 experimental，锁版本并加契约测试 |
| `session.stats` | `GET /api/experimental/session/stats` | **200 可用** | 可用；返回全局范围聚合，非单会话 |
| `session.interrupt` | `POST /api/session/:id/interrupt` | **200 可用**，返回 `{interrupted}` | 可用；与 `session.wait` 配合做超时/取消 |
| `event.subscribe` | 共享多路复用，无自动重连 | `/api/event` SSE，15s 心跳 | daemon 自建看门狗+重连；重连后重新读状态 |
| provider/model 列表 | `/api/provider`、`/api/model` | 异步加载，等待后正常；配置 `providers` 生效 | 轮询到目标 provider 出现；`hidden` agent 注意列表过滤 |
| 权限 action | 通用字符串 action | 写工具受 `edit` 控制，存在 `write` action 但对此工具无效 | 配置/会话权限用 `edit`/`shell` 等真实 action 名 |

**锁版本建议**：

1. 把沙箱镜像中的 opencode 二进制版本与 `@opencode/client` 版本成对锁定（镜像 digest + client lockfile 一起进 run fingerprint），升级时一起升并跑 `sdk-probe` 契约测试。
2. 当前 `2.0.30` 与 `2.6.4` 在本次用到的接口上可用，但存在 `/api/server` 404、`/api/experimental/*` 依赖与目录就绪竞态；建议升级 `@opencode/client` 到与 2.6.4 同代版本（若发布）并用契约测试验证；短期至少把 `sdk-probe` 的断言作为升级门禁。
3. 不依赖未公开/experimental 端点做关键路径：等待完成优先用事件 + `session.get().outcome` 轮询，`session.wait` 作为加速或短超时封装；断线重连后必须重新查询状态而不是重放旧事件。

## 4. 仍未验证项

- **真实 provider 端到端**：无 provider 凭据，未调用真实 OpenAI/Anthropic 兼容端点；真实认证头、长流/超时错误分类、真实 usage/cost 字段、限流/429 传播未在本轮验证。若需完成，需提供测试 provider key 或本地可信任的兼容网关并在沙箱内复跑。
- **SSE 首事件偶发延迟**：探针中观察到新 `event.subscribe` 首次连接偶发 >2.5s 未收到 `server.connected`（重试或稍后成功），原因未定位（可能是 opencode 事件流初始化竞态或 Bun UDS fetch 行为）；生产 daemon 需带 connect timeout 与重试。
- **中断会话用量**：被中断的慢流会话 tokens/cost 为 0（上游未发 usage 即被取消）；modelProxy 侧计费/降级估算需作为预算依据。
- **权限 action 全集**：仅验证 read/edit(write 工具)/shell/webfetch/websearch 与会话覆盖；其他工具（skill/browser/subagent 等）的 action 名与优先级未穷举。
- **配置热更新/API 更新**：仅验证配置目录启动注入；运行中更新 provider/agent 配置或 `POST /api/config` 未验证。
