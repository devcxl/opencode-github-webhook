# ADR 0004：转发通道作为第二入口

- 状态：已采纳（2026-12-23 随精简同步）
- 日期：2026-10-16

## 背景

实时事件可以靠外部 `gh webhook forward` 或公网 hook 投到本地端口，但需要额外进程或暴露端口；临时 hook 也不会自动回收。

## 决策

保留**转发通道**作为第二个入口：插件自己按仓库创建 dev webhook，用 WebSocket 接上事件流，把每条投递交给与 HTTP 入口相同的 ingest，并把处理结果作为回执写回。

- 协议来自 `cli/gh-webhook` v0.2.0 源码：建 hook、`ws_url`、`{Header, Body(base64)}` 帧、先连后激活、回执、断线重连。
- 通道默认开启（`forward.enabled`），订阅各仓库规则里的事件；只需要 GitHub token，WebSocket 由 token 鉴权，hook 不配置 HMAC secret。
- 与监听器并存；也可以关掉 `listen.enabled` 只留通道。
- 建 hook 返回 403 时该仓库标记 `unavailable`，不再重试。
- 启动时清扫同仓库里已有的转发器 hook，退出时删除自己创建的 hook。

## 后果

正面：

- 不需要外部进程或端口即可获得实时事件。
- hook 生命周期由插件管理：启动清扫、退出删除。
- 两条入口共用同一套验签、过滤、去重与入队逻辑。

代价：

- 依赖 GitHub 未公开的转发能力，可能随 GitHub 变化失效。
- 每个仓库同时只允许一个转发连接。
- 启动清扫会删除人工 `gh webhook forward` 创建的 hook。
- 重启窗口内的事件会丢（无对账、无持久化队列）。
