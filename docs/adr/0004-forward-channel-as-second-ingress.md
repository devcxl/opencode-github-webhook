# ADR 0004：转发通道作为第二个入口

- 状态：已采纳（M5 落地中）
- 日期：2026-10-16
- 相关：设计 `docs/design.md` §9.6 / §11；规格 issue #22；本 ADR **修订 ADR 0001** 的"被否决的备选"之一

## 背景

ADR 0001 选择了"插件自开监听端口"作为唯一入口，并把"在插件里复刻 `gh webhook forward` 的 WebSocket 协议"列为**被否决**的备选，理由有三条：

1. 连的是 GitHub 内部未公开服务，官方限定开发用途；
2. 每个 repo 同时只允许一个人连；
3. 不支持 App webhook。

实际使用后，这三条代价被重新评估，同时"只有一个入口"本身产生了新的代价：

- 实时事件依赖**外部进程**（`gh webhook forward`），它一停，实时性就没了；插件自身不构成事件通道。
- 需要一个**监听端口**作为投递落点，端口被占或不想暴露端口时没有替代路径。
- 临时 hook **不会自动回收**（GitHub 每种事件类型上限 20 个），每次联调都要人工清理。
- `triage` 链路**没有对账**补偿：没有实时事件，新 issue 永不被分类（review/ready 还有对账兜底）。

用户明确要求：插件运行时本身就相当于 `gh webhook forward` 在运行——事件与上下文按规则直接创建会话。

## 决策

新增**转发通道（forward channel）**作为第二个入口：插件自己按仓库创建 dev webhook，自己用 WebSocket 接上事件流，把每条投递交给**与 HTTP 入口相同**的投递处理函数，并把处理结果作为回执写回。

- 协议契约（建 hook 的请求体、`ws_url`、`{Header, Body(base64)}` 帧、先连后激活、回执、断线语义）来自 `cli/gh-webhook` v0.2.0 源码，并写进设计文档以便对照。
- 通道**默认开启**（`forward.enabled`），订阅 `forward.events`（默认 `pull_request`、`issues`）。
- 通道与监听器**并存**：`listen.enabled` 默认仍为 true，操作者可以只留通道（彻底不要端口），也可以只留监听器（公网 hook / 隧道）。
- 通道不保证可用时降级为"仅对账"：建 hook 返回 403 即标记该仓库 `unavailable` 并停止重试。
- `dryRun: true` 时不创建 hook（"完全无写入"包括不在仓库里留 hook）。

对 ADR 0001 三条否决理由的处置：

1. **未公开服务**：这是预览能力，可能变化或被收回。缓解：契约落档（含出处）、403 自动降级、通道从来不是唯一入口（监听器与对账都在）。
2. **每 repo 一人**：本系统是单用户自托管，与"同时只允许一个连接者"相容。代价是启动清扫会删掉别人（或自己手动 `gh webhook forward`）留下的转发器 hook——操作者已明确接受这条口径，清扫逐条记日志。
3. **不支持 App webhook**：本系统本来就用个人 PAT 身份，不是 GitHub App（ADR 0002 的上下文不变）。

## 后果

正面：

- 不跑外部进程、不依赖端口即可获得实时事件；`triage` 不再只有对账缺位。
- hook 生命周期由插件负责：启动清扫（含崩溃遗留）、退出删除。
- 投递语义（验签、hook 白名单、路由、幂等）仍只有一份实现，两条入口共用。

代价（明确接受）：

- 每次启动"清扫 + 重建"hook，重启期间有数秒窗口没有实时事件；缺口由对账兜底。
- 启动清扫会删除本仓库内所有指向 `webhook-forwarder.github.com` 的 hook，包括人工创建的。
- 通道的可用性取决于一个预览能力；不可用时功能降级，但不会静默：状态与控制面明确可见。
- 依然**不做 hook 复用**（不复用就需要一张状态表，且崩溃后拿不到 `ws_url`）。

## 证据

- 协议：`cli/gh-webhook` v0.2.0 源码（`webhook/create_webhook.go`、`webhook/forward.go`），2026-10-16 核对。
- 实测事实（`docs/guides/live-forwarding.md`）：仓库级转发只需 `repo` scope；临时 hook 的 `config.url` 为 `https://webhook-forwarder.github.com/hook` 且不会自动过期；连接建立前到达的 `ping` 可能拿到转发器后端返回的 404。
- 验收：`docs/guides/m5-acceptance.md`（issue #29）。
