# 真实 `gh webhook forward` 联调记录

- 日期：2026-10-16
- 目的：验证**未经合成的真实链路**（GitHub → 转发器 → 本插件），并顺带回答设计 §15 Q1（PAT scope）
- 结果：**通过**。真实投递被验签、路由、入库，并驱动了一次真实的 triage 判定

## 1. 环境

```bash
P=/tmp/opencode/fwdaccept
# 隔离 opencode 实例（provider 从 env 取 key，因此 symlink 一份 provider 插件）
XDG_STATE_HOME=$P/state XDG_DATA_HOME=$P/data XDG_CACHE_HOME=$P/cache \
  OPENCODE_CONFIG_DIR=$P GHW_WEBHOOK_SECRET=<secret> GHW_GITHUB_TOKEN=$(gh auth token) \
  OPENCODE_SERVER_PASSWORD=<pw> opencode serve --port 47370
# 插件配置：listen.port=8080、repos 只含 devcxl/opencode-github-webhook、dryRun=true

# 转发器（与用户最初给的命令同形）
gh webhook forward --repo devcxl/opencode-github-webhook \
  --events push,pull_request,issues,issue_comment \
  --url http://localhost:8080/webhook --secret <secret>
```

## 2. 观测结果

转发器启动后，GitHub 侧自动出现后端创建的临时 hook：

```
{"id":698912163,"active":true,"events":["issues","issue_comment","pull_request","push"],
 "url":"https://webhook-forwarder.github.com/hook"}
```

**真实事件 1**：新建 issue #8 → 转发器投递 → 本插件处理：

```
"msg":"delivery handled","event":"issues","action":"opened",
"repo":"devcxl/opencode-github-webhook","deliveryId":"f94f0e6c-c920-11f1-85e6-34c2482c63ba",
"outcome":"accepted","jobId":"f94f0e6c-…"
```

关键点：`deliveryId` 是**真实的 GitHub UUID**（不是我本地构造的），DB 里同时记下了 `hook_id=698912163` ⇒ `X-Hub-Signature-256`、`X-GitHub-Delivery`、`X-GitHub-Hook-ID` 三个头都真实到达并通过校验。

该投递驱动了真实任务（隔离实例的 DB 时间线）：

```
#8 skipped/dry-run  claimed → fetched-issue #8 open labels=[] → labels-resolved allowed=[bug,enhancement,question,documentation]
                    → session-created → guard-active → prompted → idle
                    → planned intent=bug confidence=0.75 apply=[bug] → dry-run-publish → skipped(dry-run)
```

**真实事件 2**：在 issue #8 上发评论 → 按 M2 的路由表记为忽略：

```
"msg":"delivery ignored","event":"issue_comment","action":"created","reason":"event-not-handled:issue_comment"
```

**GitHub 侧看到的投递结果**（我们返回的状态码会回传，所以这是往返闭环的证据）：

```
event=issues        status_code=202  delivered_at=2026-10-16T05:18:09.753Z
event=issue_comment status_code=200  delivered_at=2026-10-16T05:18:34.786Z
event=ping          status_code=404  delivered_at=2026-10-16T05:17:52.909Z
```

## 3. Q1 的答案：`repo` scope 足够

本机 token scopes 只有 `admin:public_key, gist, read:org, repo, workflow`（**没有** `admin:repo_hook`），而：

- 后端成功创建了 hook（上面 id 698912163）；
- 本地成功删除了 hook（`gh api -X DELETE repos/{owner}/{repo}/hooks/{id}` 返回空、随后 `hooks` 数量为 0）。

⇒ 仓库级转发**只需要 `repo`**；`admin:org_hook` 只在 org 级转发时才需要（与官方文档一致）。

## 4. 三条实测的运维事实（写进了设计 §9.6）

1. **临时 hook 不会自动回收**：转发器退出后 20s，hook 仍 `active=true`（`updated_at` 停在创建时刻）。GitHub 对"每种事件类型最多 20 个 hook"有上限，因此**每次转发结束都要手动确认/清理**：
   ```bash
   gh api repos/{owner}/{repo}/hooks --jq '.[] | "\(.id) \(.config.url)"'
   gh api -X DELETE repos/{owner}/{repo}/hooks/{id}
   ```
2. **首条 `ping` 投递可能拿到 404，但不是我们返回的**：证据链 —— ① 源码（`cli/gh-webhook` 的 `forwardEvent`）确认 `--url` 存在时 CLI 原样 POST 到该 URL 并回传本地状态码；② 本地对 `/webhook` 投递 ping 返回 **200 并入库**；③ 事件表里**没有** ping 记录 ⇒ 这条 404 来自转发器后端（hook 刚创建、WS 客户端尚未接上时的窗口），与插件无关。为避免以后再靠推理，接收端现在会对未匹配路径记一条 `request to an unknown path`（含 path/method/event）。
3. **同一 repo 同时只能一人转发**（官方限制）：本次联调期间该仓库的转发被我占用。

## 5. 复现与清理

```bash
# 起实例 → 起转发器 → 触发事件（开 issue / 发评论）→ 观察：
grep -oE '"msg":"delivery (handled|ignored)"[^}]*' $P/server.log | tail -5
gh api repos/{owner}/{repo}/hooks/{id}/deliveries --jq '.[] | "\(.event) \(.status_code)"'
# 收尾：停转发器、删遗留 hook、停隔离实例
```

本次结束后：遗留 hook 已删除（`hooks` 数量 0），隔离实例已停止，用户的常驻服务未受影响（全程 HTTP 200）。

## 6. 遗留物

- 该仓库里留下联调产生的 issue #8（含一条评论）与之前的 #2–#7、PR #1，可随时关闭/删除。
