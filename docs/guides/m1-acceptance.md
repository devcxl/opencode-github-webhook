# M1 验收记录：PR 自动 review 闭环

- 日期：2026-10-16
- 阶段目标（设计 §13 M1）：workspace 供给/回收、session 编排、输出解析、行内评论定位、写回层
- 结果：**通过**，并已在一个真实 PR 上发布了一条真实 review（含 2 条行内评论）

## 1. 单元层

```bash
bun test          # 88 pass / 0 fail
bun run typecheck # tsc --noEmit 无输出
```

覆盖要点：路由表（草稿/fork/机器人/规模/未配置仓库）、契约解析（末块优先、尾逗号、schema 默认值、失败原因）、行号定位（hunk 解析、多 hunk、结尾换行不产生幻影行、区间格式化）、写队列（串行 + ≥1s 间隔 + 失败不断链）、GitHub 客户端（重试、429 retry-after、4xx 不重试、204）、**真实 git 的 worktree 供给**（bare 缓存 / localPath 复用 / diff 截断 / 缺 pull ref 报错）、review job 集成（dry-run 不发布、发布一条 COMMENT + 行内、标记幂等、护栏未就绪 fail-closed、纠偏重试、规模闸门、closed/draft）。

## 2. 真机验收（隔离 opencode 实例 + 真实 PR + 真实模型）

准备：隔离配置目录（`OPENCODE_CONFIG_DIR` + 独立 `XDG_*`），插件条目指向本仓库；因为 provider 从环境变量取 key，隔离目录里需要 symlink 一份 provider 插件：

```bash
ln -sfn ~/.config/opencode/plugins/half-cabbage-provider.ts $P/plugins/
ln -sfn ~/.config/opencode/plugins/half-cabbage              $P/plugins/
# agents.gh-review 用 half-cabbage/deepseek-v4.1-flash；env: HALF_CABBAGE_API_KEY（继承）、
# GHW_GITHUB_TOKEN=$(gh auth token)、GHW_WEBHOOK_SECRET
XDG_STATE_HOME=$P/state XDG_DATA_HOME=$P/data XDG_CACHE_HOME=$P/cache \
  OPENCODE_CONFIG_DIR=$P opencode serve --port 47350
```

测试 PR：`devcxl/opencode-github-webhook#1`（新增 `src/example/divide.ts`，两个刻意的边界问题）。投递用真实 payload + openssl 独立计算的签名。

链路时间线（真实运行，`job_events`）：

```
claimed → fetched-pull #1 open head=f97bf75 → workspace-ready（diff 15 行）
→ files-fetched（1 file, commentable lines: src/example/divide.ts:1-8）
→ session-created → guard-active → prompted → idle（约 2 分钟）
→ parsed 2 comments, verdict=concerns → dry-run-publish 2 inline, 0 degraded → skipped(dry-run)
```

真发布（`dryRun: false`）：

```
→ published review 5542931299 → succeeded published
```

GitHub 侧核对：

| 检查 | 结果 |
| --- | --- |
| review | `id 5542931299, state COMMENTED, commit_id f97bf75…, user devcxl` |
| 行内评论 | 第 **3** 行（`return a / b;`）、第 **7** 行（`return Number(value);`），均 `side=RIGHT`，均带 `**[minor]**` 前缀 |
| 正文尾部 | `成本 …… tokens · 会话 ses_…` + 标记 `<!-- ghw:review:f97bf755… -->` |
| 幂等（同 PR 再投一次，新 delivery id） | `{"outcome":"ignored","reason":"duplicate-business-key"}`；GitHub 上 review 数量仍为 **1** |
| 工作树回收 | 任务结束后 `worktrees/<repo>/<job>` 已删除 |

## 3. 真机验收抓到的四个问题（都已修，并留了回归测试/记录）

1. **git 调用缺少 `cwd`**：`fetch` / `worktree add` 没设工作目录，git 实际运行在"调用者当前目录"。单测里那恰好是项目仓库，于是**假绿**，还把 `refs/ghw/*` 写进了项目仓库。
   - 修复：`runGit/runGitOrThrow` 的 `cwd` 改为**必填**（编译期杜绝），每个调用点显式指定；
   - 回归测试：断言供给前后"本测试所在仓库的 `refs/ghw/*` 不变"，且 refs 确实落在预期的仓库（缓存克隆 / localPath 克隆）。已用变异实验验证该断言在缺 `cwd` 时会失败。
2. **git HTTPS 认证格式**：`Authorization: Bearer <pat>` 被 GitHub 的 git 端点拒绝（`remote: invalid credentials`），而同一个 token 调 REST API 正常。正确形式是
   `Authorization: Basic base64("x-access-token:<token>")`。已写进 `src/core/workspace/git.ts` 的注释与设计 §5.4。
3. **行号语义歧义（设计缺陷）**：首跑时模型给的是 `pr.diff` 里的行号（9/13），而契约要的是**新文件行号**（3/7），导致 2 条意见全部降级。修复方式不是"猜"，而是把可评论行号直接写进 prompt：
   - 先在会话前 `GET /pulls/{n}/files`，用 `commentableLines(patch)` 算出每个文件的可评论行号，以 `path: 1-8` 形式列给模型；
   - prompt 明确写"`line` 是新版本文件里的行号，不是 diff 内的行号、不是 hunk position"；
   - 修复后 `2 inline, 0 degraded`，行内评论落在正确行。
4. **隔离实例的所有权**：验收期间多个实例共享 DB 时，第二个实例绑不上 8080 只会退避重试，**投递仍被第一个实例处理**（旧代码/旧配置），一度让人误以为"配置没生效"。→ 每次验收前先确认 `ss -ltnp | grep 8080` 的属主，或先清干净再起。

## 4. 复现命令（节选）

```bash
# 1) 起隔离实例（见 §2）
# 2) 激活插件（也是加载触发器）
curl -s -u opencode:$PW -G --data-urlencode "location[directory]=$P/locA" \
  http://127.0.0.1:47350/api/plugin | grep -q github-webhook
# 3) 投递（签名与线上实现一致：HMAC-SHA256 over 原始 body）
sig="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$secret" -r | cut -d' ' -f1)"
curl -X POST -H "x-github-event: pull_request" -H "x-github-delivery: <uuid>" \
     -H "x-hub-signature-256: $sig" -d "$BODY" http://127.0.0.1:8080/webhook
# 4) 观察
bun -e 'const {Database}=require("bun:sqlite");const db=new Database("<dbPath>");
  console.log(db.query("select status,reason from jobs order by created_at desc limit 3").all())'
```

## 5. 已知限制（M1 有意为之）

- 只有 review 一条链路：`issues` / `issue_comment` 仍走 `none`（M2/M3）。
- 护栏只有第一层（会话 `permissions`：敏感路径 deny + 读写类工具 deny）；工具白名单与命令拦截在 M4。
- 预算闸门未接入（`permissions` 里没有 per-job 成本上限逻辑），M3 随 implement 一起做。
- 对账（reconcile）未实现，M3。
- `refs/ghw/*` 会留在被用作 git 源的仓库里（设计 §7 已注明）；本仓库的验收残留已清理。
- 测试 PR `devcxl/opencode-github-webhook#1` 保留作为演示，可随时关闭。
