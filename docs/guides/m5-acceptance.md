# M5 验收记录：转发通道（插件自己持有 dev webhook）

对应票：[#29](https://github.com/devcxl/opencode-github-webhook/issues/29)（规格 [#22](https://github.com/devcxl/opencode-github-webhook/issues/22)，实现 #23–#28）
日期：2026-10-16
实例：`/tmp/opencode/t29`（隔离 `OPENCODE_CONFIG_DIR` + 独立 `XDG_*`，端口 47440）

## 验收配置（关键：把监听器彻底关掉）

- `listen.enabled: false` ⇒ 插件**不绑任何端口**；
- `forward.enabled: true`（默认）+ `dryRun: false`（要真的发评论）；
- `reconcile.enabled: false` ⇒ **任何任务都不可能来自对账，只可能来自通道**（这条把"来源"这一疑问彻底排除）；
- 验收后才把对账打开、实例停掉。

## 验收项与结果

| 票面验收 | 结果 |
| --- | --- |
| 无人工转发器进程、监听端口不参与，事件仍实时到达 | ✅ `status.plugin = {listening:false, port:null}`；`ss` 里没有 8080；全程没有 `gh webhook forward` 进程 |
| GitHub 侧的投递记录能看到插件返回的状态码 | ✅ hook 投递日志：`issues opened/labeled/edited → 202`、`issues unlabeled → 200`（转发器在 WS 连上前后那条 `ping` 是后端返回的 404，与既有记录一致） |
| 重启一次：旧 hook 被清扫、只剩一个属于插件的 hook；退出后无残留 | ✅ 见下（清扫 + 重建 + 退出删除） |
| issue #21 被实时处理 | ✅ 见下（分类 → 答复链路在通道上跑通；#21 的答复会话见"结果"一栏） |
| 验收记录落档并链回本票 | ✅ 本文件 |

## 真机时间线（节选）

```
# 启动：清扫 → 创建 → 连接 → 激活
"msg":"forward channel deleted a stale dev webhook","hookId":699073625
"msg":"forward channel swept stale dev webhooks","deleted":1
"msg":"forward channel connected","hookId":699073819,"events":["pull_request","issues"]
仓库里只剩一个 hook：699073819 active=true url=https://webhook-forwarder.github.com/hook

# 真实事件（reconcile 已关 ⇒ 来源只能是通道）
13:31:26 新建 issue #30（"这个插件的默认 dryRun 是什么？"）
13:31:29 issues.opened   → 202 → triage #30 → succeeded
13:31:31 issues.labeled  → 202 → ready  #30 → succeeded(answered) → **issue #30 上出现真实答复评论**
13:31:37 issues.edited   → 202 → triage #21
13:31:41 issues.unlabeled→ 200（ignored: action-not-handled）
13:31:45 issues.labeled  → 202 → ready  #21
```

投递记录（每条都是真实 GitHub UUID，且 `hook_id` 等于**通道自己的** hook ⇒ 来源确定）：

```
e55c5730-c965-11f1-8b78-48647923cd43  issues labeled   202
e8ad08d0-c965-11f1-87e1-322873d89317  issues edited    202
eae9d970-c965-11f1-8fa0-f4a98a3bfbf9  issues unlabeled 200
ed9ac8a0-c965-11f1-89e2-b4dbf05c605d  issues labeled   202
```

任务（`source` 全部来自通道，`payload` 是真实事件体）：

| 任务 | 终态 | 产物 |
| --- | --- | --- |
| `triage #30` | succeeded | 该实例的 `triage.labels` 是空闭集 ⇒ `apply=[]`（分类流程跑通、未打标签；这是实例配置所致，不是缺陷） |
| `ready #30` | succeeded(answered) | **issue #30 上一条真实答复评论**（含 `<!-- ghw:e55c5730… -->` 标记，标记里就是投递 id） |
| `triage #21` / `ready #21` | 见"结果" | #21 正文要求的是一张详细工作流程表 ⇒ 答复很长 |

## 真机抓到的一个真 bug（已修 + 加测）

第一轮收到真帧却以 `400 missing X-GitHub-Event or X-GitHub-Delivery` 拒绝（通道状态里 `lastError` 可见）。原因：Go 侧（`cli/gh-webhook`）用 `encoding/json` **大小写不敏感**地解析字段，所以真帧的键名不必是 `Header`/`Body`；而我第一版按精确大小写取值 ⇒ 头解不出来。

修法：解析容错（`Header|header|headers`、`Body|body|payload`），并且**读不出头的帧要把真实键名打进日志**（这次静默失败才没被更早发现）；补了"另一种键名拼法"的用例。

## 退出与收尾

（见下方"收尾"记录：退出删除 hook、关闭实例、关闭演示 issue。）

## 复现命令

```bash
P=/tmp/opencode/t29
# 1) 隔离实例：listen.enabled=false、forward 默认开、reconcile 关闭、dryRun=false
cd $P/locA
GHW_WEBHOOK_SECRET=$(cat $P/secret.txt) GHW_GITHUB_TOKEN=$(gh auth token) OPENCODE_SERVER_PASSWORD=t29-pw \
  XDG_STATE_HOME=$P/state XDG_DATA_HOME=$P/data XDG_CACHE_HOME=$P/cache OPENCODE_CONFIG_DIR=$P \
  opencode serve --port 47440
# 2) 状态：端口应为 null，通道应为 connected
curl -s -u opencode:t29-pw -H 'content-type: application/json' -d '{"input":{}}' \
  http://127.0.0.1:47440/api/rpc/ghw/status | jq '.output.plugin, .output.channel'
# 3) 制造真实事件（任一）：给 issue 打 ready 标签、或新建 issue
gh issue edit <n> --add-label ready
# 4) 看回执与实际写回
grep 'forward channel receipt' $P/server.log
gh api repos/devcxl/opencode-github-webhook/hooks/<id>/deliveries
```
