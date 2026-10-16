# M0 验收记录

- 日期：2026-10-16
- 阶段目标（设计 §13 M0）：宿主骨架 —— config / store(bun:sqlite) / listener / loop / rpc / 日志
- 结果：**通过**（唯一未做的是需要真实仓库的 `gh webhook forward` 联调，见文末）

## 1. 单元与静态检查

```bash
bun test          # 38 pass / 0 fail（签名向量、config、store、receiver 的请求路径与真端口）
bun run typecheck # tsc --noEmit 无输出
```

`bun test` 覆盖的关键点：GitHub 官方签名向量 `sha256=757107ea…`、坏签名/短签名/sha1 头拒绝、嵌套 config 默认值、未知 config 键报错、幂等三层（投递重复 → `duplicate`，业务键重复 → `ignored`，队列满 → `dropped`）、原子领取（高优先级先领、领过不再领）、stale running 恢复、`requeueJob`。

## 2. 隔离实例联调（不碰正在运行的 opencode）

准备：

```bash
P=/tmp/opencode/m0accept
# opencode.json: plugins: [{ "package": "<repo>", "options": { "configPath": "$P/ghw-config.json" } }]
# ghw-config.json: { "listen": { "port": 8080, "secretEnv": "GHW_WEBHOOK_SECRET" }, "store": { "dbPath": "$P/store/ghw.db" } }
cd $P/locA
GHW_WEBHOOK_SECRET=<secret> XDG_STATE_HOME=$P/state XDG_DATA_HOME=$P/data XDG_CACHE_HOME=$P/cache \
  OPENCODE_CONFIG_DIR=$P opencode serve --port 47330
# 触发加载（这一步既是"激活"，也是插件的加载触发器）
curl -s -u opencode:$PW -G --data-urlencode "location[directory]=$P/locA" http://127.0.0.1:47330/api/plugin
```

签名用**独立实现**（openssl）计算，避免"用被测代码验证被测代码"：

```bash
sig="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$secret" -r | cut -d' ' -f1)"
curl -X POST -H "x-github-event: pull_request" -H "x-github-delivery: del-accept-1" \
     -H "x-hub-signature-256: $sig" -d "$BODY" http://127.0.0.1:8080/webhook
```

观测结果：

| 检查项 | 期望 | 实测 |
| --- | --- | --- |
| 插件加载 | `/api/plugin` 中 `github-webhook` = active | `[('github-webhook', {'status': 'active'})]` |
| 监听端口 | 8080 被 opencode 进程占用 | `LISTEN 127.0.0.1:8080 users:(("opencode",pid=567640))` |
| 有效投递 | 202 + job id | `HTTP 202 {"outcome":"accepted","job_id":"del-accept-1","kind":"unknown"}` |
| 重复投递（同 `X-GitHub-Delivery`） | 200 duplicate，不重复入队 | `HTTP 200 {"outcome":"duplicate"}` |
| 坏签名 | 401，不入队 | `HTTP 401 {"error":"invalid signature"}` |
| 业务键重复 | 200 ignored | `HTTP 200 {"outcome":"ignored","reason":"duplicate-business-key"}` |
| 队列满 | 200 dropped，reason=queue-full | `{"outcome":"dropped","reason":"queue-full"}` |
| `/healthz` | 200 | `{"status":"listening","port":8080}` |
| 控制面 | `POST /api/rpc/ghw/status` 返回队列与实例状态 | `queue={'queued':0,'byStatus':{'skipped':1}}`、`paused/dryRun/configPath/dbPath` 均正确 |
| worker | 领取 → 执行 → 收尾，`job_events` 有时间线 | `claimed` → `skipped(no-handler:unknown)`；M0 还没有 job handler，符合预期 |

## 3. 持久化与重启恢复

```bash
# 暂停队列 → 投递 → 任务滞留 queued；再手工制造一条"陈旧 running"
curl -s -u opencode:$PW -H 'content-type: application/json' -d '{"input":{}}' http://127.0.0.1:47330/api/rpc/ghw/pause
bun -e '...update jobs set status="running", started_at=<now-1h>, attempts=0 where id="del-accept-1"...'
kill <opencode pid>   # 模拟更新/重启
# 重启同配置实例并激活
```

观测：

- 重启前 DB：`del-accept-1 = running`、`del-accept-3 = queued`（数据未丢）。
- 重启后日志：`recovered stale jobs from a previous run {"requeued":1,"failed":0}`。
- 随后两条任务都被领取并收尾（M0 无 handler → `skipped`），最终状态 `attempts=1`。

## 4. 端口争用与退避

```bash
node -e 'require("http").createServer((q,s)=>s.end("x")).listen(8080,"127.0.0.1")' &   # 先占住 8080
# 起隔离实例并激活插件
```

观测：

- `"listener bind failed; will retry" retryInMs:1500 error:"Failed to start server. Is port 8080 in use?"`
- 释放端口后：`"listener bound" port:8080`，`ss` 显示 opencode 持有 8080，`/healthz` 200。
- 退避序列为 1.5s → 3s → 6s …（上限 60s，见设计 §9.1）。

## 5. 多实例并发（每个 location 一个实例共享同一队列）

```bash
# 同一个隔离实例里先后激活两个 location → 两个插件实例（日志中 "github-webhook ready" 出现 2 次）
# limits.concurrency = 2，因此每个实例还各有两条泵
# 连发 6 条不同投递（multi-1 … multi-6）
```

观测：

- `setup` 两次 → 两个实例；第二个实例的监听绑定失败并按退避重试（`retryInMs:1500` → `3000`），主实例持有端口。
- 6 条投递全部 `HTTP 202`。
- `job_events` 中每个任务恰好一条 `claimed`；`jobs` 中 6 条任务 `attempts` 全为 1 ⇒ **无任务被领取两次、无重复处理**。
- 这正是设计 §4/§9.1 里"单条原子 `UPDATE … RETURNING`"要保证的性质，现在有实测证据。

## 6. 未完成的验收项（需要真实仓库）

设计 §13 原列的 `gh webhook forward --secret` 联调需要：一个目标仓库 + 你的账号触发一次真实事件 + `admin:repo_hook` scope（设计 §15 Q1 未验证）。本机等价路径（真实 socket + 独立实现签名 + 真实 HTTP 往返）已全部通过。

联调命令：

```bash
gh webhook forward --repo <owner>/<repo> \
  --events pull_request,issues,issue_comment \
  --url http://localhost:8080/webhook \
  --secret "$GHW_WEBHOOK_SECRET"
# 之后在 GitHub 上做一次动作（开 issue / 开 PR），观察 http://127.0.0.1:8080 侧日志出现 202 + job_id
# 同时在 GitHub 的 webhook delivery 页面可以看到我们返回的 {"outcome":"accepted","job_id":...}
```

## 7. 实现注记（防止后人"顺手简化"踩回去）

- **zod 4 的 `.default()` 是短路语义**：`z.object({...}).default({})` 会原样返回 `{}`，**不会**应用内层字段的默认值。嵌套对象必须用 `.prefault({})`（会把默认值再解析一遍）。`test/config.test.ts` 的 "applies defaults for an empty object" 与 "keeps a repository block and its nested defaults" 就是这条的回归测试。
- **控制面用 zod schema 直接注册 RPC**：`Rpc.PortableDefinition` 接受 StandardSchemaV1，zod 4 天然满足，因此不需要引入 effect。
- **控制面注册失败不致命**：`createReceiver`/`createWorkerLoop` 是关键路径，RPC 注册异常只记 `error` 日志并继续（`src/host/rpc.ts`）。
- **每个实例都会开同一个 SQLite 并各起自己的泵**：这是刻意的（设计 §9.1），安全性由原子领取保证，已在 §5 验证。

## 8. 已知限制（M0 有意为之）

- 没有 job handler：所有任务被记为 `skipped(reason:"no-handler:unknown")`。真实的 review / triage / implement 在 M1–M3。
- 没有 router：`kind` 固定为 `unknown`，业务幂等键是占位实现（M1/M2 移到 `core/router`）。
- `dryRun` 目前只是配置与状态展示，M1 起写动作才读它。
- 未实现：worktree 供给、GitHub 写回层、对账、护栏（分别在 M1/M2/M3/M4）。
