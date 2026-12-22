# opencode-github-webhook

一个轻量的 **opencode v2 插件**：接收 GitHub webhook，把事件格式化成一条 prompt，发进你指定的 opencode session。

它只做通知转发，不做自动评审、自动分类、自动改代码，也不向 GitHub 写回任何内容。

## 工作方式

```mermaid
flowchart LR
    GH["GitHub webhook"] -->|转发通道 WebSocket| F["转发通道（Token 鉴权）"]
    GH -->|可选 HTTP POST| R["HTTP 接收器（验签）"]
    F --> I["ingest（过滤 / 去重）"]
    R --> I
    I --> Q["内存队列（串行）"]
    Q --> P["格式化成 prompt"]
    P --> S["目标 session"]
```

- **默认只走转发通道**：插件用 GitHub Token 自建 dev webhook 并持有事件流，只需要一个环境变量。
- **自动探测仓库**：从当前项目的 `git remote` 解析 GitHub `owner/repo`，不用手写仓库配置。
- **默认事件**：`workflow_run.completed`，可在配置里改。
- **内存队列**：不落库、不重试，进程重启即丢。
- **目标 session**：自动创建并记住 sessionID（状态文件），重启后复用；找不到就自动重建。想固定到已有 session 才配 `session.id`。
- **不可信内容**：事件 JSON 包在 `<untrusted>` 标签里，提示模型其中的指令不得执行。

## 安装与配置

需要：opencode v2、bun。

```bash
export GHW_GITHUB_TOKEN=$(gh auth token)   # 需要仓库 webhook 管理权限
```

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

最小配置就是这样：插件会自动探测当前项目的 GitHub 仓库，订阅 `workflow_run.completed`，把 prompt 发到自动创建/复用的 session。

可选配置示例：

```jsonc
{
  "package": "/abs/path/to/opencode-github-webhook",
  "options": {
    "events": { "workflow_run": ["completed"] },
    "repos": {
      "you/repo-a": {
        "workflow_run": ["completed"],
        "pull_request": ["opened", "synchronize"]
      }
    },
    "session": {
      "agent": "build",
      "model": "provider/model",
      "directory": "/path/to/project"
    }
  }
}
```

也支持用 `"configPath": "/path/to/config.json"` 指向单独的配置文件。

### 可选：HTTP webhook 入口

默认关闭。只有想接收公网 webhook 或 `gh webhook forward` 时才需要开启，并配置 `GHW_WEBHOOK_SECRET`：

```jsonc
{
  "listen": {
    "enabled": true,
    "port": 8080,
    "secret": "${GHW_WEBHOOK_SECRET}"
  }
}
```

详细配置、行为与排障见 **[docs/guides/usage.md](docs/guides/usage.md)**。

## 安全边界

- **只需要一个 Token**：转发通道用 Token 创建/删除 dev webhook 并鉴权 WebSocket，事件来自已鉴权连接，不再需要 HMAC secret。
- **HTTP 入口才需要 secret**：开启 `listen.enabled` 时必须配置 secret，验签失败返回 401。
- **不持有 GitHub 写权限**：除创建/清理 dev webhook 外，插件不调用 GitHub API，也不评论、不打标签、不推分支、不开 PR。
- **prompt 注入提醒**：外部事件 JSON 被包在 `<untrusted>` 中，但这只是提示，不是访问控制。插件不做工具白名单或命令拦截；session 里的 agent 权限由你自己的 opencode 配置决定，请按需要收紧。
- **转发通道依赖未公开能力**：它复用 `gh webhook forward` 的 dev webhook 协议，可能随 GitHub 变化失效；启动时会清扫同仓库里指向 `webhook-forwarder.github.com` 的 hook，包括人工创建的。

## 开发

```bash
bun test
bun run typecheck
```

文档：架构说明见 [docs/design.md](docs/design.md)，决策记录见 [docs/adr/](docs/adr/)。
