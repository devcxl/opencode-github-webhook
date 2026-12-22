# 使用手册

`opencode-github-webhook` 把 GitHub webhook 事件格式化成 prompt，发进指定的 opencode session。
架构说明见 [../design.md](../design.md)。

## 1. 它是什么

- 默认通过转发通道接收事件：用 GitHub Token 自建 dev webhook 并持有事件流。
- 默认从当前项目的 git remote 自动探测 GitHub 仓库。
- 按仓库/事件/动作过滤，去重后放进内存队列，串行发送到 session。
- 自动创建并记住目标 session；也支持固定 `session.id`。
- 不做 PR 评审、issue 分类、自动改代码，也不向 GitHub 写回。

## 2. 前置条件

- opencode v2。
- bun。
- `GHW_GITHUB_TOKEN`：转发通道使用，需要仓库 webhook 管理权限（classic `repo` scope，或 fine-grained `Webhooks: Read and write`）。
- 可选 HTTP 入口额外需要 `GHW_WEBHOOK_SECRET`。

## 3. 安装

配置直接写在 `opencode.json` 的 plugin `options` 里：

```jsonc
// ~/.config/opencode/opencode.json
{
  "plugins": [
    {
      "package": "/abs/path/to/opencode-github-webhook",
      "options": {
        "session": { "agent": "build" }
      }
    }
  ]
}
```

也可以保留独立配置文件，用 `"configPath": "/path/to/config.json"` 指定。

最小配置会自动完成：探测当前项目仓库 → 订阅 `workflow_run.completed` → 发送到自动创建/复用的 session。

## 4. 配置参考

### 顶层

| key | 默认 | 说明 |
| --- | --- | --- |
| `github.apiBase` | `https://api.github.com` | GitHub API 地址 |
| `github.tokenEnv` | `GHW_GITHUB_TOKEN` | token 所在环境变量名 |
| `forward.enabled` | `true` | 转发通道开关；开启时需要 token |
| `autoDetectRepo` | `true` | 未配置 `repos` 时从 git remote 探测仓库 |
| `events` | `{ "workflow_run": ["completed"] }` | 自动探测仓库使用的事件过滤 |
| `repos` | — | 显式仓库规则，见下 |
| `queueMax` | `200` | 内存队列上限 |
| `logFile` | 状态目录 `ghw.log` | 自定义路径或 `"off"` |
| `logLevel` | `info` | `info` / `warn` / `error` |

### `repos` 与 `events` 写法

形状是 `仓库 → 事件 → 允许的 action 列表`；空数组表示该事件的所有 action：

```jsonc
{
  "repos": {
    "you/repo-a": {
      "workflow_run": ["completed"]
    },
    "you/repo-b": {
      "pull_request": ["opened", "synchronize"],
      "issues": []
    }
  }
}
```

- 配置了 `repos` 就不再自动探测。
- 未配置 `repos` 时，自动探测到的仓库套用顶层 `events`。
- `autoDetectRepo: false` 可彻底关闭自动探测。

自动探测执行 `git -C <当前 location> remote -v`，优先 `origin`，支持 https / ssh / git 协议与 `git@github.com:owner/repo.git`。

### `listen`（可选 HTTP 入口）

| key | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 是否开 HTTP 入口 |
| `host` / `port` / `path` | `127.0.0.1` / `8080` / `/webhook` | 监听地址与路径 |
| `secret` | — | 验签 secret，支持 `"${ENV}"` |
| `secretEnv` | `GHW_WEBHOOK_SECRET` | secret 环境变量名 |
| `hookIdAllowlist` | `[]` | 只接受这些 `X-GitHub-Hook-ID` |
| `rebindBaseMs` / `rebindMaxMs` | `1500` / `60000` | 端口被占时的重试退避 |

### `session`

| key | 默认 | 说明 |
| --- | --- | --- |
| `id` | — | 固定目标 sessionID（可选） |
| `agent` | `build` | 自动新建会话时使用的 agent |
| `model` | — | `"providerID/id"` 或 `{ "providerID": "...", "id": "..." }` |
| `directory` | 插件当前 location | 自动新建会话的目录 |
| `title` | `GitHub 通知` | 自动新建会话的标题 |

没有 `session.id` 时，插件把自动创建的 sessionID 记到 `$XDG_STATE_HOME/opencode-github-webhook/sessions.json`，重启后复用；session 被删了就自动重建。

### 环境变量引用

任何字符串值都可以写成整串 `"${NAME}"`，载入时替换；变量未设置会启动失败。
`$${NAME}` 表示字面量 `${NAME}`。`tokenEnv` / `secretEnv` 的值是变量名，不插值。

## 5. 两条入口

### 5.1 转发通道（默认）

`forward.enabled: true` 时，插件会为每个仓库：

1. 清扫仓库中已有的 `webhook-forwarder.github.com` dev webhook；
2. 创建新的 dev webhook（订阅该仓库规则里的事件）；
3. 拨通 `ws_url`（Token 鉴权）后激活；
4. 收到帧后交给 ingest，并把处理结果回写给 GitHub；
5. 插件停止时删除自己创建的 hook。

注意事项：

- WebSocket 已由 Token 鉴权，hook 不再配置 secret，也不需要 `GHW_WEBHOOK_SECRET`。
- 依赖 GitHub 未公开的转发协议，可能变化或失效。
- 启动清扫会删除同仓库内人工 `gh webhook forward` 创建的 hook。
- 每个仓库同时只允许一个转发连接。
- 创建 hook 返回 403 时该仓库标记为 `unavailable`，不再重试。

### 5.2 HTTP 入口（可选）

开启 `listen.enabled` 后必须配置 secret：

- `POST /webhook`（路径可配）：读取原始 body → 验签 → 过滤 → 入队。
- `GET /healthz`：返回监听状态，无鉴权。
- 响应：`202 accepted`、`200 duplicate/ignored/dropped`、`400 缺头/非 JSON`、`401 验签或 hook 白名单失败`、`503 未配置 secret`。

GitHub 仓库 Settings → Webhooks 添加时：Payload URL 指向 `http://<地址>:<port><path>`，Content type 选 `application/json`，Secret 与配置一致。

## 6. 日志

默认同时写 stdout 与 `$XDG_STATE_HOME/opencode-github-webhook/ghw.log`（0600，5 MiB 轮转，保留 `.1`）。
`logFile: "off"` 只写 stdout。结构化 JSON 行，敏感字段名自动脱敏。

## 7. 排障

| 症状 | 原因 / 处置 |
| --- | --- |
| 启动失败：`github token is not configured` | 开启 forward 时必须设置 `GHW_GITHUB_TOKEN`；或设 `forward.enabled: false` |
| 启动失败：`webhook secret is not configured` | 只有开启 `listen.enabled` 才需要；设 `GHW_WEBHOOK_SECRET` 或关掉 HTTP 入口 |
| 日志提示未探测到 GitHub remote | 当前 location 不在 git 仓库内或 remote 不是 GitHub；配置显式 `repos` |
| 收不到事件 | 检查仓库规则、事件、action 是否命中；日志里会有 `已忽略` 及 reason |
| HTTP 返回 401 | secret 不一致，或 `hookIdAllowlist` 没包含投递的 hook id |
| 返回 `dropped` | 内存队列达到 `queueMax`，或插件正在停止 |
| 转发通道 `unavailable` | token 没有 webhook 管理权限，或转发能力不可用；可退回 HTTP 入口 |
| 自动建会话失败 | 检查 `session.agent` 是否存在、`session.model` 格式是否为 `providerID/id`、目录是否可访问 |
| 日志里看不到 | 后台服务模式下 stdout 会被丢弃，看状态目录的 `ghw.log` |
