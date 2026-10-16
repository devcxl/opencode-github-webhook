# M2 验收记录：issue 自动分类打标签

- 日期：2026-10-16
- 阶段目标（设计 §13 M2）：路由表、标签闭集、`issue_state`
- 结果：**通过**。5 个真实 issue 的判定全部正确落库，两层授权闸门均验证有效

## 1. 单元层

```bash
bun test          # 118 pass / 0 fail（12 个文件）
bun run typecheck # tsc --noEmit 无输出
```

M2 新增覆盖：`issues` 路由（opened/reopened/edited、PR 排除、仓库/开关/机器人过滤、body_hash 幂等键、关联度闸门）、`selectLabels`（闭集 + 置信度）、triage job（dry-run 不写、只应用缺失标签、闭集外标签丢弃、低置信度落兜底、兜底标签不存在则不落、`createMissingLabels` 只创建即将应用的标签、评论开关与标记幂等、关联度复检、每日上限、closed/locked/PR 跳过、护栏未就绪 fail-closed）、worker 的有界重试（`expired` → 重排一次）、文本事件"晚于 idle"的等待语义、scratch 目录按仓库稳定。

## 2. 真机验收（隔离实例 + 真实 issue + 真实模型）

测试数据：仓库 `devcxl/opencode-github-webhook` 上的 5 个 issue（#2 崩溃报告、#3 功能请求、#4 配置提问、#5 内容模糊、#6 已带 `bug` 标签）。payload 由 `gh api` 的真实 issue 数据构造（因此 `body_hash` 与真实投递一致），签名由 openssl 独立计算。

### 2.1 dry-run 回放（5/5）

```
#2 skipped/dry-run intent=bug       confidence=0.95 apply=[bug]         rejected=[]
#3 skipped/dry-run intent=feature   confidence=0.95 apply=[enhancement] rejected=[]
#4 skipped/dry-run intent=question  confidence=0.95 apply=[question]    rejected=[]
#5 skipped/dry-run intent=bug       confidence=0.4  apply=[needs-triage] rejected=[]
#6 skipped/dry-run intent=bug       confidence=0.9  apply=[]            rejected=[]
```

要点：`#5` 置信度 0.4 < 0.6 ⇒ 落兜底 `needs-triage`；`#6` 已有 `bug` ⇒ `apply=[]`（不会重复 POST）。

### 2.2 真发布（dryRun=false）

```
#2 succeeded  intent=bug      confidence=0.98 apply=[bug]          applied: bug
#3 succeeded  intent=feature  confidence=0.95 apply=[enhancement]  applied: enhancement
#4 succeeded  intent=question confidence=0.95 apply=[question]     applied: question
#5 succeeded  intent=bug      confidence=0.5  apply=[needs-triage] applied: needs-triage
#6 succeeded  intent=bug      confidence=0.85 apply=[]             （未做任何写操作）
```

GitHub 侧核对：`#2 [bug]`、`#3 [enhancement]`、`#4 [question]`、`#5 [needs-triage]`、`#6 [bug]`（保持原样）。

### 2.3 两层授权闸门（`author_association`）

配置 `triage.allowedAssociations = ["MEMBER"]` 后：

| 投递 | 路由器层 | 任务层（用真实 API 数据复检） | 结果 |
| --- | --- | --- | --- |
| 诚实 payload（`OWNER`） | `ignored / association-not-allowed:OWNER` | 未执行 | issue 无变化 |
| **伪造 payload（自称 `MEMBER`）** | `accepted`（放行） | `skipped / association-not-allowed:OWNER` | issue 无变化 |

⇒ payload 里的字段是可伪造的输入，所以任务层必须按 API 的真实数据复检；两层都拦住时，"越权触发"连一次模型调用都不会发生。

## 3. 真机验收抓到的四个问题（都已修 + 回归测试）

1. **durable 事件晚于 idle（最严重）**：`session.wait()` 返回 idle 时，携带文本的 `session.text.ended` 事件可能还没到。任务读到空文本 → 误判为"模型没给 JSON" → 发一次无谓的纠偏 → 模型第二次回答**没有 fence** → 判 `invalid-output`。5 个任务里 2 个因此失败，而模型第一次的回答其实完全合规。
   - 修复：`waitForAssistantText(sessionID, { since })` 按**assistantMessageID 变化**等待（而不是读一次），review 与 triage 都改用它；
   - 回归测试：`test/session-runtime.test.ts` 用"延迟 300ms 才喂事件"的方式复现该竞态并断言等到文本；同时断言 `since` 命中旧消息时会超时返回 null。
2. **`createMissingLabels` 会创建用不到的标签**：原先遍历"配置里缺的所有标签"，会污染仓库标签空间。修复为只创建**即将应用**且仓库缺失的那些。
3. **每日上限把排队任务也计入**：一批 issue 同时进队列时，每个任务看到的计数都包含整批，于是全部被拒（包括本该放行的前几个）。修复：只统计**已启动/已结束**（`status <> 'queued'`）的任务，并补了确定性测试。
4. **每个任务一个 scratch 目录 ⇒ 插件实例堆积**：triage 不需要仓库代码，最初每个任务建一个新目录 → 每个目录一个 opencode location → 一个插件实例，多个实例争抢 8080 并持续刷日志（实测同时出现 6+ 个实例）。
   - 修复：scratch 目录**按仓库稳定复用**（`<state>/scratch/<owner>__<repo>`），实例数收敛为"每个仓库一个"；端口抢占失败只在前两次记 `warn`，之后降到 `debug`。

另外观察到一次 **provider 侧零 token 挂起**（会话 5 分钟没有任何输出），据此加了**有界重试**：`expired` 且 `attempts < limits.maxAttempts`（默认 2）时把任务重新入队；重试仍未完成才落 `expired`。

## 4. 复现命令（节选）

```bash
P=/tmp/opencode/m2accept
# 隔离实例（provider 从 env 取 key，因此需要 symlink 一份 provider 插件）
ln -sfn ~/.config/opencode/plugins/half-cabbage-provider.ts $P/plugins/
ln -sfn ~/.config/opencode/plugins/half-cabbage              $P/plugins/
GHW_WEBHOOK_SECRET=<secret> GHW_GITHUB_TOKEN=$(gh auth token) \
  OPENCODE_SERVER_PASSWORD=<pw> XDG_STATE_HOME=$P/state XDG_DATA_HOME=$P/data \
  XDG_CACHE_HOME=$P/cache OPENCODE_CONFIG_DIR=$P opencode serve --port 47360
# 激活插件 + 投递（签名 HMAC-SHA256 over 原始 body）
curl -s -u opencode:<pw> -G --data-urlencode "location[directory]=$P/locA" \
  http://127.0.0.1:47360/api/plugin | grep -q github-webhook
```

**关于证据的时效**：本阶段的隔离实例、payload 与数据库都在 `/tmp/opencode/m2accept` 下；该目录在之后的一次宿主重启中被清空（/tmp 是易失的）。上面的观测输出是当时的记录，长期可复现的凭据是**代码 + 测试**（`bun test` 覆盖了同样的判定路径）。

## 5. 已知限制（M2 有意为之）

- 只做"打标签"与可选的追问评论；不做 issue 的答复/实现（M3）、不做对账（M3）、没有成本闸门（M3）。
- 护栏仍只有第一层（会话 `permissions`）；工具白名单/命令拦截/权限自动 reject 在 M4。
- 标签闭集需要人工在配置里声明；`needs-triage` 等兜底标签若仓库中不存在则不会创建（避免擅自新增标签）。
- 测试遗留：issue #2–#7（含闸门测试用 #7）与 PR #1 仍在仓库里，可随时关闭或删除。
