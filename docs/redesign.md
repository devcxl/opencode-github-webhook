# 重新设计：GitHub × opencode 自动化机器人

- 状态：**提案**（未实施，待评审）
- 日期：2026-12-17（同日修订：评审盲区 1–5 与优化项 A–C 已并入，见 §13）
- 范围：从核心需求重新推导架构，**不继承**现有代码里"插件宿主 / 反向转发通道 / 钩子护栏"等前提；
  只保留被实践证明正确的局部原则（结构化输出、AI 提议代码执行、人工闸门、dry-run、永不 merge）。

---

## 0. 一页结论

**把系统做成一个独立的常驻守护进程（daemon）+ 可替换的沙箱化执行面，而不是塞进 opencode 插件里的"半常驻"进程。**

```mermaid
flowchart LR
    GH["GitHub<br/>webhook"] -->|HTTPS via cloudflared| D

    subgraph D["ghw daemon（唯一可信控制面，持有全部凭据）"]
        direction TB
        A["验签 → 落库 → 202"]
        Q["SQLite 队列 / 租约 / 工作流状态机"]
        R["Reconciler（定期对账；webhook 只是快速路径）"]
        W["GitHub 写回层（限流 / 幂等 / 永不 merge）"]
        A --> Q --> R
        Q --> W
    end

    D -->|每任务一个沙箱| S
    subgraph S["沙箱（无 GitHub 凭证、无网络或白名单出口）"]
        direction TB
        C["独立克隆（只挂载任务目录）"]
        O["opencode 会话"]
        C --> O
    end
    S -.->|UDS modelProxy| D
```

1. **控制面与执行面分离**：daemon 持有 GitHub 凭证；agent 运行在无凭证的沙箱里，只通过
   `@opencode/client`（官方 SDK）或沙箱内的 opencode server 交互。凭证边界从"黑名单拦截"变成**进程/文件系统边界**。
2. **Webhook 只是提示，Reconciler 才是真相**：所有写操作前重新拉取 GitHub 当前状态；定期对账补上
   停机/漏投/乱序事件。不再依赖未公开的 `webhook-forwarder` 通道，也不再接受"漏了就漏了"。
3. **沙箱是必需的，不是可选项**：`implement` 会在仓库里跑测试命令（不可信代码），`worktree` 不是安全边界，
   而且 worktree 的 `.git` 是纸链接、挂进沙箱要么坏了 Git 要么被迫挂宿主主仓库的 `.git`（逃逸面）。
   每个任务在容器/微虚机中运行，使用**独立本地克隆**（不是 worktree）、默认无网络（仅 UDS 模型代理 + 可选白名单出口）、
   无宿主 HOME、无密钥。
4. **身份用 GitHub App，PAT 仅作本地兼容模式**：细粒度权限、按仓库安装、1 小时安装令牌、独立 bot 身份，
   不再出现"自审 422 / 评审混入个人身份"的问题。
5. **单进程模块化单体**：SQLite + 单 daemon 足以支撑单用户；不引入 Temporal/Kafka/Postgres。
   队列领取用租约 + 心跳，工作流步骤可恢复；所有外部副作用都有幂等键。
6. **薄插件（可选）不再承担任何核心路径**：控制面用 CLI + 仅监听本机/Unix socket 的管理接口。

---

## 1. 核心需求

### 1.1 产品目标

| 编号 | 场景 | 触发 | 产物 | 硬约束 |
| --- | --- | --- | --- | --- |
| W1 | PR 自动评审 | PR opened / ready_for_review / reopened / synchronize | 一条 `COMMENT` 评审：总评 + 能落到新增行上的行内评论 | 同一 head SHA 只评一次；不 approve / request-changes |
| W2 | Issue 自动分类 | issue opened / reopened / edited | 闭集标签（只增不减）+ 置信度阈值；记录 intent | 不发明仓库不存在的标签；可关自动建档 |
| W3 | `ready` 授权执行 | 有权限的人给 issue 打 `ready` 标签 | 提问类 → 评论答复；变更类 → 隔离实现、跑仓库测试、推分支 + **草稿** PR | 人工闸门；永不自动合并 |

### 1.2 跨领域需求

- **安全**：issue/PR 正文、diff、仓库文件、测试代码全部是不可信输入；**凭证永不进入 agent 可触达范围**；
  高风险动作需要人工授权；所有写动作可审计、可干跑（dry-run）。
- **可靠**：签名校验；投递/业务/写回三层幂等；崩溃恢复；有界重试；超时；背压；opencode 重启期间任务不丢；
  漏掉的 webhook 能自动补上。
- **可运维**：一条命令启动；配置启动时校验；`status / pause / resume / retry / cancel / doctor`；
  结构化日志 + 每任务步骤时间线；预算（token 与美元）与限流。
- **可扩展**：新增一种自动化只需加一个工作流定义 + 输出契约，不改接收端与队列。
- **本地优先、单用户**：不要求公网 SaaS、多租户、高可用；允许需要一个可达的 HTTPS ingress（公网或隧道）。

### 1.3 非目标

- 不自动 merge（任何形态）。
- 不做多租户 / 团队权限系统 / 横向扩展。
- 不做通用 CI 或通用工作流平台。
- 不把 opencode 本身改造成沙箱；隔离由运行环境提供。

---

## 2. 现有架构的根本问题（为什么重设计）

现有实现把"插件宿主"当成默认前提，由此产生了一串不是 bug、而是**架构性**的代价：

| 现状 | 根因 | 后果 |
| --- | --- | --- |
| 插件按 location 懒加载，入口不是 7×24 | 宿主不能由插件控制生命周期 | 漏事件；靠 `globalThis` 存进程级单例；bind-or-skip 抢端口 |
| 钩子按 location 隔离 | 宿主机制 | 每个 worktree 都要"激活闸门"等插件加载；护栏不保证覆盖 |
| 每次新目录都加载一个插件实例 | 宿主机制 | 端口竞争、实例泄漏、日志噪音 |
| token 与 agent 同进程 | 宿主机制 | 只能靠工具白名单/命令黑名单；`bash` 仍是宿主 shell，可读 `~/.ssh`、可外联 |
| 依赖未公开的 `webhook-forwarder` WebSocket 协议 | 想"自带转发" | 契约可能变、每 repo 一人、启动清扫删除别人的 hook、有断流窗口 |
| 删除了对账 | 转发通道补上了"实时"的错觉 | opencode 启动/重启窗口、out-of-order 事件无人处理 |
| 在宿主机上执行 `testCommand` | implement 工作流需要的验证 | **直接执行不可信仓库代码**，worktree 拦不住任何东西 |
| 个人 PAT 身份 | 最初简化 | 无法区分 bot / 人；不能 approve 自己的 PR；权限是"该用户在该仓库的全部权限" |

**现有设计中值得保留的判断**：AI 只输出结构化 JSON、由代码执行写动作；写动作白名单且串行限流；
`ready` 标签作为人工授权；`dryRun` 默认开；`COMMENT`-only；闭集标签；纯函数路由与输出解析；
每任务一个隔离目录；`job_events` 时间线；双口径（token + USD）预算。

---

## 3. 最佳实践依据（一手来源）

| 结论 | 来源 |
| --- | --- |
| 必须在 10 秒内返回 2XX；先入队再异步处理；用 `X-GitHub-Delivery` 去重；GitHub **不会自动重投**失败投递；需自行补投/对账 | GitHub Docs, *Best practices for using webhooks*；*Handling failed webhook deliveries* |
| 重投保持 `X-GitHub-Delivery` 不变；签名只覆盖 body，不覆盖 header；投递与业务去重是两个键，各自唯一约束 | GitHub Docs（同上）；行业实践（delivery receipt + job 同事务） |
| 长期运行的无值守集成应使用 GitHub App：细粒度权限、按安装范围访问、安装令牌 1 小时过期、bot 独立身份；官方明确"不要用 PAT 作为长期自动化身份" | GitHub Docs, *Deciding when to build a GitHub App*；*Best practices for creating a GitHub App* |
| 事件不保证有序；工作应基于"重新读取当前状态"而非事件快照 | GitHub Docs；webhook 实践（out-of-order 处理） |
| `worktree` 只隔离源码编辑，不隔离进程、网络、凭据、宿主文件系统 | *Designing Execution Boundaries for Coding Agents*；JetBrains / NVIDIA / Claude Code 安全部署指南 |
| agent 沙箱应：只挂载任务目录、非 root、drop caps、只读根文件系统、默认拒绝出口、白名单出口；凭据不注入沙箱，由外层代理解注入；跑不可信代码优先 VM/微虚机/加固容器 | NVIDIA *Practical Security Guidance for Sandboxing Agentic Workflows*；Claude Code *Securely deploying AI agents*；*Sandbox a Coding Agent* |

> 外部链接见文末 [§12 参考](#12-参考)。

---

## 4. 目标架构

### 4.1 组件图

```mermaid
flowchart TB
    GH["GitHub App webhook"] -->|"HTTPS via cloudflared tunnel"| HTTP

    subgraph D["ghw daemon（Bun/Node 单进程，模块化单体，systemd user unit）"]
        direction TB
        HTTP["adapters/http POST /webhooks/github<br/>raw body → HMAC 验签 → 头校验<br/>事务写 deliveries + tasks → 202"]
        ORC["application/orchestrator<br/>worker pool（默认并发 1）<br/>领取租约 → 执行工作流 → 心跳 → 幂等写回 → 释放租约"]
        REC["reconciler（启动时 + 周期）<br/>GitHub 当前状态 → 期望任务（补漏/恢复/清理）"]
        CTRL["控制面：CLI `ghw …` + 仅本机 admin API + /healthz /readyz"]

        subgraph PORTS["ports / adapters"]
            direction LR
            P1["GitHubPort<br/>GitHubAppAuth / PatAuth + Octokit"]
            P2["AgentPort<br/>opencode client / 沙箱内 opencode"]
            P3["WorkspacePort<br/>local clone / patch / branch / push"]
            P4["SandboxPort<br/>docker / podman / microVM"]
            P5["StorePort<br/>drizzle + SQLite（WAL）"]
        end

        HTTP --> ORC
        ORC --> REC
        ORC --> PORTS
        CTRL --> PORTS
    end

    ORC -->|"创建/驱动会话（SDK 或沙箱内 server）"| SBX
    ORC -->|"推分支 / review / 标签 / 评论（仅 daemon）"| API["GitHub REST API"]

    subgraph SBX["沙箱（每任务一个，无 GitHub 凭证，无宿主 HOME）"]
        direction TB
        CLONE["独立克隆（唯一 rw 挂载）"]
        SESSION["opencode session"]
        CLONE --> SESSION
    end

    SBX -.->|"UDS modelProxy（无网络）"| PROXY((modelProxy))
    PROXY --- ORC
```

**为什么不再做成 opencode 插件一体的宿主**：插件生命周期由宿主按 location 懒加载决定，无法提供 7×24 入口、
无法隔离凭据、无法定义干净的执行边界。外部进程通过官方 `@opencode/client`（服务发现 + Basic Auth）或
`opencode serve` 驱动会话是官方支持的接入方式；daemon 与 opencode 解耦后，opencode 重启期间队列照常接收，
恢复后继续执行。

### 4.2 三个边界

| 边界 | 内容 | 原则 |
| --- | --- | --- |
| **Ingress** | HTTPS 接收器（公网或隧道） | 只做验签 + 持久化入队 + 202；不访问 GitHub / 不跑 git / 不建会话 |
| **Control plane（daemon）** | 队列、工作流、GitHub 写回、预算、对账、控制面 | 唯一持有 GitHub 凭证与私钥；所有外部写动作只在这里发生 |
| **Execution plane（sandbox + opencode）** | agent 会话、读文件、编辑、跑测试 | 无 GitHub 凭证；只看到本任务的**独立克隆**；默认无网络；模型密钥由沙箱外 UDS 代理注入 |

### 4.3 技术选型

| 层 | 选型 | 理由 |
| --- | --- | --- |
| 运行时 | Bun（已在本机可用；`bun:sqlite`、`Bun.serve`） | 单二进制/单进程简单；若要用容器镜像也可换 Node |
| HTTP | `Bun.serve` + 小路由（或 Hono） | 只有一个入口路由，不需要框架 |
| 存储 | SQLite（WAL）+ drizzle ORM + 迁移器 | 单用户本地；事务支持足够；保留现有 drizzle 经验 |
| 队列 | 自建 `tasks` / `task_attempts` + 租约 + 心跳（事务原子领取） | 需求简单；不引入 Redis/PG/Temporal；可测试、可审计 |
| GitHub | `octokit`（`@octokit/rest` + throttling/retry 插件）+ GitHub App 认证 | 官方 SDK；限流与 secondary limit 处理成熟 |
| 身份 | **GitHub App**（默认）；Fine-grained PAT（兼容模式） | 最小权限、短时令牌、独立身份 |
| Agent 调用 | `@opencode/client`（官方 v2 SDK）驱动沙箱内每任务临时 `opencode serve`（统一 sandbox-server） | 不依赖插件宿主/钩子；不维护共享 server 双路径 |
| 沙箱 | 默认 Docker（rootless 优先），prepare/agent 双容器共享克隆；域名白名单代理 | 真正的凭据/文件/网络边界 |
| 校验 | zod | 配置、webhook 最小字段、agent 输出契约 |
| 日志 | JSON 行到 stdout + 可选轮转文件；`task_events` 表 | 与现有经验一致；daemon 由 systemd/journald 收日志 |
| 配置 | JSON（带 JSON Schema / zod 校验），支持 `${ENV}` 引用 | 与现有配置习惯一致；启动 fail-fast |
| CLI | `ghw serve / status / retry / cancel / pause / resume / doctor / auth` | 运维不依赖 opencode TUI |

---

## 5. 关键设计

### 5.1 接收端：10 秒约束下只做一件事

```
POST /webhooks/github
  1. raw = await req.arrayBuffer()                     // 必须在解析 JSON 之前
  2. 校验 X-Hub-Signature-256 = HMAC-SHA256(secret, raw)，timingSafeEqual；失败 401
     缺 secret → 503（绝不跳过验签）；缺必需头 → 400
  3. 解析最小信封（event/action/repo/delivery id/sender）
  4. 路由为纯函数 route(event, action, payload, config) → {kind, dedupeKey} | {ignored, reason}
  5. 单个 SQLite 事务：INSERT deliveries（delivery_id 主键）+ INSERT tasks（业务 dedupe 唯一索引）
     重复投递 → 200 duplicate；被过滤 → 200 ignored；入队成功 → 202 {taskId, kind}
  6. 请求线程到此结束
```

- **413 限制 body 大小**（例如 5 MiB），只订阅必需事件（`pull_request`、`issues`；需要追问再订阅 `issue_comment`）。
- `X-GitHub-Delivery` 只在验签通过后才用于去重（否则可被抢先占位）；同一 delivery id 但内容不同返回 409（异常）。
- 队列满时：high 优先级（ready）保留；非关键（triage/review 的重复触发）可拒绝并让 reconciler 兜底；
  **不能为入队阻塞**。
- 不用插件 RPC（拿不到原始 body/头），也不自己开未公开的 WebSocket 转发通道。
- **入口部署：推荐 cloudflared tunnel**（`cloudflared tunnel run` 或 ingress 转发到本机 `127.0.0.1:8080`）：
  daemon 只监听回环，不暴露公网端口、不需要公网 IP/证书管理；GitHub App 的 Webhook URL 指向 tunnel 域名。
  tunnel 断线期间事件由 Reconciler 补偿；healthz 只对本地开放。

### 5.2 Reconciler：webhook 是提示，不是真相

GitHub webhook 没有重投、不保证顺序、会漏。因此把**期望状态**作为唯一真相：

- **启动时 + 每 N 分钟（默认 5 min，可配）**，按仓库枚举：
  - open PR 的最新 head（未 draft、在规模闸门内）→ 若没有该 head 的 review job/标记 → 生成 review 任务；
  - open issue 的 body_hash 与 `issue_profiles` 不一致 → triage 任务；
  - 带 `ready` 标签且没有对应 `ReadyGrant`，或 Grant 未消费且内容哈希匹配 `authorized_content_hash` → W3 任务；
    Grant 与内容不再匹配 → 标 `stale` 并拒绝执行；
  - **补建 Grant 必须回溯事件**：仅看到 issue 当前带 `ready` 标签不足以签发授权（不知道谁、何时打的）。
    对账发现"有标签无 Grant"时，查询 `GET /repos/{owner}/{repo}/issues/{n}/events`（或 timeline API）取最近一次
    `labeled(ready)` 事件，核验 actor 权限与事件时间；若无法查到、或授权内容在标签事件后发生变化、
    或无法确认正文未变 → **不签发 active Grant**，标记 `needs-manual-relabel`（评论提示人工重新打标签），
    宁可漏跑也不盲目授权；
  - 过期租约的 `TaskAttempt` → 结束并回收 Task；孤儿 clone/沙箱 → 清理；
  - 失败的投递（可选，用 GitHub deliveries API，仅保留 3 天）→ 触发重放。
- **条件请求省配额**：每个仓库/端点缓存 `ETag` / `Last-Modified`（`reconciler_cache` 表），对账请求带
  `If-None-Match` / `If-Modified-Since`；GitHub 返回 304 不计入 API 配额（条件请求仅在 304 时免费）。
  只拉取有变化的数据；分页仍设每轮上限。
- 所有工作流执行前**重新 GET 当前资源**（PR 的 head SHA、issue 的标签/正文），**不按事件快照行事** ⇒ 乱序事件
  不会把新状态覆盖回旧状态；重复事件被业务 dedupe 键挡住。
- Reconciler 产出的任务与 webhook 产出的任务走**同一** `enqueue()`（同一 dedupe 键），因此互不重复。
- 预算/暂停/并发闸门对 reconciler 同样生效；每轮对账有请求上限与时间窗，避免 API 失控。
- 对账也负责状态机收敛：`publishing` 任务在所有 intent 终态后落到 `succeeded/failed`；`sending` 租约过期的
  intent 回 `pending` 或 `failed`；`running` 但租约过期的 Attempt 标 `expired`；发现新 revision 时将旧 Task
  置 `superseded` 并取消其活动 Attempt / pending intent。

### 5.3 任务模型：状态机、租约、幂等

```mermaid
stateDiagram-v2
    state "Task" as T {
        [*] --> pending: enqueue
        pending --> running: claim（创建 Attempt，写租约）
        running --> pending: 可重试失败 / 租约过期（attempt 结束）
        running --> succeeded: 无外部写意图 / 全部 skipped
        running --> publishing: 结果已校验，PublicationIntent 已落库
        publishing --> succeeded: 全部 intent sent / skipped
        running --> failed: 永久错误 / 重试耗尽
        publishing --> failed: intent 永久失败 / 重试耗尽
        pending --> canceled: 人工取消
        running --> canceled: 人工取消（终止 Attempt）
        publishing --> canceled: 人工取消（取消 pending intent）
        pending --> superseded: 出现更新 revision
        running --> superseded: 出现更新 revision（终止 Attempt）
        publishing --> superseded: 出现更新 revision（取消 pending intent）
    }
    state "TaskAttempt" as A {
        [*] --> running
        running --> succeeded
        running --> failed
        running --> expired: 超时 / 租约过期
        running --> canceled
    }
    state "AttemptStep" as S {
        [*] --> pending
        pending --> running
        running --> completed
        running --> failed
        running --> skipped
    }
```

- 分开建模 **Task（要做什么）** 与 **TaskAttempt（一次执行）**：租约、心跳、沙箱、工作区、会话只属于 Attempt；
  重试 = 同一 Task 下新建 Attempt（`attempt_no+1`），Task 回到 `pending` 并设 `available_at` 退避。
- 领取：事务内取最早可执行 Task，创建 `TaskAttempt(running)` + 写租约；`running` 期间每 15s 续租心跳；
  过期租约由 reconciler 结束该 Attempt（`expired`）并让 Task 回到 `pending` 或 `failed`。
- **执行步骤只做观测**：每个 Attempt 记录 `AttemptStep` 行（`provision / prepare / agent / parse / test /
  publish / cleanup`）用于时间线与耗时；**不是可断点续跑的工作流引擎**。容器/会话无法可靠接管：
  daemon 崩溃或租约过期时，Attempt 标 `expired` → 清理容器与目录 → 新 Attempt 从头重跑。
  已有 `PublicationIntent` 保证"发布失败不重跑 agent"，足够覆盖恢复语义。
- **发布阶段独立**：Attempt 产出并落库 `PublicationIntent` 后即结束，Task 进入 `publishing`，由 publisher
  串行限流执行；全部 intent 终态为 `sent/skipped` 才算 Task 成功。发布重试不重跑 agent。
- **变更制品必须先持久化再清理沙箱**：`push_branch` 需要改动内容。publish 准备阶段把校验通过的
  `git diff --binary <baseSha>`（已 `git add -A` 含新增文件）写入 daemon 管理的制品目录
  `<state>/cas/sha256/<digest>`（内容寻址，0600），`PublicationIntent` 保存 `artifact_ref = sha256`；
  沙箱随后才可清理。publisher 执行 `push_branch` 时按 sha256 校验并应用到 daemon 侧干净克隆再推送；
  制品保留到 intent 终态（`sent/failed/canceled`）后再按引用/TTL 清理，网络抖动/重启都不丢改动。
- **围栏令牌与 CAS 转移**：所有状态推进用条件更新（`WHERE status=期望 AND lease_epoch/fence=当前`），
  租约过期后旧 worker/旧 publisher 即使复活也不能覆盖新状态；`attempt_no` / `claim_epoch` 单调递增即围栏令牌。
- **新 revision 显式取代旧任务**：同一目标出现更新修订（PR 新 head、issue 新 body、新 ReadyGrant）时，
  旧 pending/running/publishing 任务转 `superseded`，活动 Attempt 被取消，pending intent 取消。
- **三层幂等**：
  1. 投递：`deliveries.delivery_id` 主键；
  2. 业务：`tasks` 上 `(dedupe_key, dry_run)` 在 `status IN ('pending','running','publishing','succeeded')` 的部分唯一索引；
     key 由领域函数从 `TaskSpec` 生成（`review:{repo}#{pr}#{headSha}`、`triage:{repo}#{issue}#{bodyHash}`、
     `ready:{repo}#{issue}#{grantId}`），不手拼；
  3. 写回：所有写动作先落 `PublicationIntent`（唯一幂等键 + marker），publisher 执行前查重；
     body 内不可见标记（`<!-- ghw:review:sha -->` / `<!-- ghw:{taskId} -->`）；分支名由代码生成、
     已存在且分叉则拒绝覆盖；草稿 PR 按 head 查询去重。
  - **dryRun 与正式运行分开去重**：`dry_run` 参与唯一索引；先 dryRun 跑通不会挡住切到正式运行后
    同一 PR/issue 的再次执行；dryRun 的 `PublicationIntent` 标 `skipped`，不调外部 API。
- **预算校验前移到 modelProxy**：所有模型请求经 daemon 的代理层，由代理解析响应中的 usage 实时累加
  per-task / 日额度；超限立即返回 429 并断开请求，不依赖轮询会话状态与事件延迟。原有会话轮询保留为兜底。
  **流式 usage 必须显式处理**：OpenAI 兼容接口由代理注入 `stream_options: {"include_usage": true}` 并解析
  最后一个 chunk 的 usage；Anthropic 从 `message_start` + `message_delta` 汇总；P0 用真实请求验证非 0。
- **步骤表仅观测**：`task_attempt_steps` 与 `task_events` 记录阶段与耗时，不作为恢复状态机；
  崩溃后整个 Attempt 重跑（见上），外部写仍由"提交前查重 + 标记"兜底。
- **错误分类**：`retryable`（网络/5xx/429/超时/provider 抖动）指数退避 + 抖动，最多 `max_attempts`（默认 2–3）；
  `permanent`（参数非法、权限不足、契约解析失败两次、仓库超闸门）直接 failed，不浪费预算。
- **预算**：任务开始前查日额度（token 与 USD 双口径）；运行中由 modelProxy 实时累加响应 usage，
  超 per-job/日上限立即 429 并断开（会话轮询作为兜底 interrupt）；超日上限不建沙箱不建会话。
  只有超时可重试，预算中止不重试。

### 5.4 三条工作流（逻辑不变，执行方式变化）

**W1 review**：`GET PR（按 head 去重）→ 规模闸门 → 独立浅克隆（只读挂进沙箱）→ 用 opencode 会话（只读工具）
→ 取最后一条结构化 JSON → 行号按 `commentableLines(patch)` 校验 → dryRun ? 记录 : 一次性提交 COMMENT review`.
沙箱：只读挂载独立克隆；无网络；agent 工具仅 `read/grep/glob`（无 shell/write/web）。
提示词附上每个文件可评论行号区间，防止模型用 diff 内部行号。

**W2 triage**：`GET issue + labels → 只读沙箱会话 → 闭集标签 + confidence → 过滤（配置标签名且 ≥ 阈值）
→ 与现有标签求差集 → 写 PublicationIntent(labels) → upsert issue_profiles(intent, confidence, body_hash)`。不需要整个仓库时只挂
空目录 + issue 文本（更轻）；标签只增不减；`createMissingLabels=false` 不创建。

**W3 ready**：`校验 actor 权限 → 校验授权未被篡改（body_hash 绑定，见下）→ 无 intent 先 triage →
question 走只答不写沙箱；变更类走实现沙箱`：
```mermaid
flowchart TD
    A["provision 独立浅克隆 + 分支 gh-bot/issue-n<br/>（不挂宿主主仓库的 .git）"] --> B["prepare 容器（带网）<br/>域名白名单 HTTP/HTTPS 代理装依赖<br/>exit → 销毁容器"]
    B --> C["agent 容器（--network none，共享同一克隆）<br/>仅 UDS modelProxy；沙箱内起 opencode server/session"]
    C --> D["prompt（目标 + 约束 + 不可信内容包装）<br/>wait + 成本闸门（modelProxy）"]
    D --> E["解析契约<br/>implemented / needs_info / refused / answered"]
    E -->|needs_info / refused| F["仅评论说明，不推送"]
    E -->|implemented| G["agent 提交 → 同一断网容器内跑测试"]
    G -->|测试通过且 diff 非空| H["git add -A + git diff --binary &lt;baseSha&gt;<br/>写入 daemon 制品目录（持久化）"]
    H --> I["daemon 校验 diff（路径/symlink/受保护路径）<br/>应用到干净克隆"]
    G -->|失败 / 空 diff| J["不推送，记录原因"]
    I --> K["publisher 在沙箱外推分支（token 只在 daemon）→ 开 draft PR"]
```
- **授权 TOCTOU 防护（正文 + 评论）**：`ReadyGrant` 绑定 `authorized_content_hash`，其输入固定为：
  `issue.body` + **授权时间点之前**由 `allowedUsers`/具备写权限者发表的评论；其他人评论、以及授权后的新评论
  不进入 W3 prompt。执行前重新拉取并按同一规则重算哈希，与 Grant 不符 → Grant 标 `stale`、拒绝执行
  （`authorization-stale`）并评论说明需要重新打标签/确认。默认：授权只对当时的内容快照生效。
- `needs_info` / `refused` 只评论说明；`implemented` 必须测试通过且 diff 非空才推。ack 评论默认开，作为崩溃线索。
- 人工闸门：`allowedPermissions` / `allowedUsers` 校验通过的人才算授权；任务成功消费 Grant（`consumed`）。

### 5.5 Agent 契约与沙箱（安全核心）

**"AI 提议，代码执行"保持不变**：agent 只输出 schema 校验过的 JSON，代码只把字段当数据用；
不允许 agent 决定仓库/目标/端点/分支名；解析失败最多一次纠偏，仍失败则 fail closed 且不写 GitHub。

**契约**（zod 单一真相来源；`output/parse.ts` 纯函数取最后一条 assistant 文本里最后一个通过校验的 fenced block）：
- review：`summary, verdict, comments[{path,line,side,severity,body}]`
- triage：`intent, confidence, labels[{name,confidence}], comment`
- implement：`outcome, branch, summary, answer, blockers[]`

**沙箱契约**（`SandboxPort`，**默认实现 Docker**（rootless 优先），可替换 Podman / microVM）：

- **工作目录用独立本地克隆，不用 git worktree**：worktree 的 `.git` 是指向宿主主仓库绝对路径的文本文件，
  只挂 worktree 会让容器内所有 git 操作失败；若把宿主 `.git` 一起挂进去，不可信代码可改 `.git/hooks`、
  `.git/config`，在 daemon 推送时触发宿主 RCE。改用 `git clone --local --no-hardlinks`（或从缓存克隆）
  得到自带完整独立 `.git` 的目录；任务结束直接删目录并 prune 缓存。
- 每任务一个新沙箱；仅挂载该任务的独立克隆（review/triage 只读）；不挂载宿主 HOME、`~/.ssh`、`~/.aws`、
  `~/.config/gh`、Docker socket、`/tmp` 共享目录；
- 非 root、`--cap-drop ALL`、`--security-opt no-new-privileges`、只读 rootfs + 可写 tmpfs、
  pids/memory/cpu 限制、任务结束即销毁；
- **无网络 + 模型代理走 UDS**：agent 容器保持 `--network none`，宿主 modelProxy 只监听该任务专属 Unix Domain Socket
  并挂载进容器；容器内用极轻本地转发把 `127.0.0.1:<port>` 接到 UDS（或让 opencode 直接支持 UDS）。
  模型 API key 由沙箱外代理注入，沙箱内无密钥。
  - 备选（若某 provider 的客户端不支持 UDS 转发）：独立隔离网桥 + 防火墙规则，只允许访问宿主代理端口，
    拒绝其余出站/DNS。P0 必须先打通并验证这一条。
- **两阶段双容器（`--network none` 不能运行时切换）**：
  1. `prepare` 容器：带网，挂载同一任务克隆；通过宿主机**域名白名单代理**（HTTP/HTTPS CONNECT 代理，
     走隔离网桥或 UDS 本地转发；`HTTP_PROXY/HTTPS_PROXY` 注入容器）执行依赖安装。Docker 原生不支持域名级
     出口白名单，因此必须由代理校验 CONNECT 目标域名（默认拒绝、仅白名单如 `registry.npmjs.org`）；
     安装脚本不可信，仍在容器里跑；
  2. 销毁 prepare 容器（避免残留进程）；启动 `agent` 容器：`--network none`，共享同一克隆目录，
     仅挂 UDS modelProxy，启动 opencode 会话；测试也在该断网容器内跑。
  每个仓库可配独立镜像（或用仓库的 Dockerfile/devcontainer 预构建）；不再假设单一 `ghw-sandbox:latest` 通吃。
- **所有工作流统一 `sandbox-server` 模式**：每个任务在各自沙箱内起临时 `opencode serve`，daemon 经 SDK 驱动；
  不再支持共享宿主 opencode server 的 `sdk` 模式，避免控制面/执行面隔离出现两套路径。
- **daemon 侧 Git 安全**：
  - **制品持久化**：publish 准备阶段在沙箱内 `git add -A` 后取 `git diff --binary <baseSha>`
    （含新增文件，避免未追踪文件静默丢失），写入 daemon 制品目录并记录 sha256；`cleanup` 之后 publisher
    仍可从制品重建改动（见 §5.3）。
  - 沙箱内生成的提交/分支不直接信任。daemon 校验补丁路径（禁止 `..`、绝对路径、越界路径、symlink 模式
    `120000`）和**受保护路径**后再应用到宿主侧一个**干净克隆**上，由 daemon 生成最终提交并推送；
  - **受保护路径默认拒绝修改**（fail closed）：`.github/workflows/**`、`.github/actions/**`、`.gitmodules`、
    `.gitattributes` 等可触发远端 CI / 子模块行为的文件。命中即拒绝发布并记录 `protected-path` 原因；
    确需允许时只能通过仓库配置显式列出例外（默认空），不可由 agent 输出影响。
  - daemon 执行任何 git 命令都带 `-c core.hooksPath=/dev/null -c core.fsmonitor=false`，不读取不可信仓库的
    hooks/config；`.git/config` 不被挂载/复用；
  - 推送前扫描变更，拒绝任何指向仓库外部的 symlink；分支名由代码生成，已存在且分叉则拒绝覆盖。
- **绝不在宿主跑测试命令**；测试在断网沙箱中执行（若测试确需网络，由配置显式开白名单出口）。
- `implement` 的 git push 由 daemon 执行（daemon 在沙箱外、持有令牌）。
- 工具权限同时写在 opencode agent 定义（持久配置：review/triage 只读工具；implement 允许 edit/write/shell）
  作为纵深防御；不再把安全建立在"按 location 注册的钩子/命令黑名单"上。
- host 模式（无容器）仅允许 review/triage 只读工具；**implement 在 host 模式下禁用**（配置校验阶段拒绝）。

### 5.6 身份与凭证

- **默认 GitHub App**：
  - 权限最小集：`Contents: read/write`（读代码、推分支）、`Pull requests: read/write`、`Issues: read/write`、
    `Metadata: read`（Webhook 事件为 App 配置）。不需要 Administration。
  - daemon 持有 App 私钥（systemd `LoadCredential` / 0600 文件 / 环境变量三选一，**不进沙箱**）；
    用 JWT 换取安装令牌（1 小时），内存缓存，提前 5 分钟刷新；可按仓库用 `repositories` 参数收窄。
  - 身份是 `app[bot]`，评审/评论清晰区分人和 bot；仍固定 `COMMENT`，永不 approve/merge。
  - Webhook secret 高熵随机，存 secret 文件/env；不写在 URL。
- **PAT 兼容模式**：用于本地快速试跑；fine-grained、只授权目标仓库、设过期；文档明确标注限制
  （与个人身份混淆、不能审自己 PR、权限较大、长期自动化不推荐）。
- **自触发过滤**：忽略 `sender.type == "Bot"`（含自身 app bot）与 `ignore_logins`；业务层再防一次。
- **令牌读取点集中**：仅 GitHub adapter 与 git push 层；日志统一脱敏（按值 + 字段名）；不写 prompt、会话 metadata 或 env。

### 5.7 写回层

- 写回由 publisher 消费 `PublicationIntent` 完成：只领取前序 seq 已完成且租约可用的 intent，按 Task 串行；
  全局（或每安装）写间隔 ≥1s，遵守 GitHub secondary limits（内容生成 80/min、500/h，点数额度），
  429/403 按 `retry-after` 退避，5xx 有限重试 + 抖动。发送前校验 revision 仍有效，否则取消 intent。
- 白名单动作：提交 review（含行内）、加标签、发评论、推分支、开 draft PR。代码里不存在 merge 端点。
- 行内评论定位：用 `GET /pulls/{n}/files` 的 `patch` 校验行号落在新增行；不落则降级为总评引用块，不猜测。
- `dryRun: true` 时写队列只记录"将要做什么"的结构化日志，不调用任何 GitHub 写接口（包括不建 App webhook）。

### 5.8 安全模型（威胁 → 缓解）

| 威胁 | 缓解 |
| --- | --- |
| 间接 prompt injection（issue/PR/diff/仓库文件） | 外部内容包裹并声明为数据；结构化输出 + schema 校验；输出不决定目标/端点；沙箱限制爆炸半径；人工闸门；永不 merge |
| 注入导致 agent 读宿主密钥 / 外联 | 沙箱不挂载宿主 HOME/凭据，无网络或白名单出口；凭证在 daemon；模型密钥由外层代理注入 |
| 不可信仓库测试代码 RCE | 在沙箱内跑测试；宿主不执行仓库代码 |
| 伪造/重放 webhook | 原始 body HMAC + timingSafeEqual；`X-GitHub-Delivery` 主键；只接受验签通过后的投递 |
| 低权限用户触发高成本动作 | `ready` 要求 actor 具备写权限或 `allowedUsers`；预算双口径闸门；队列上限与背压 |
| token 泄漏 | GitHub App 短时令牌（1h）；私钥只在 daemon；日志脱敏；权限最小化；令牌按仓库收窄 |
| 重复写 / 重复执行 | 三层幂等 + 提交前查重 + 标记 + 租约单飞 |
| 权限提升（agent 改配置/工具） | agent 定义由操作者配置；daemon 不信任会话内权限结论；工具白名单纵深防御 |

### 5.9 可观测性与控制面

- **结构化日志**：单行 JSON（`ts, level, msg, deliveryId, jobId, repo, kind, step, sessionId, error`），脱敏；
  默认 stdout（systemd/journald），可选 `/var` 或状态目录轮转文件。
- **`task_events` 时间线**（可带 `attempt_id`）：`received → routed → workspace_ready → sandbox_started →
  session_created → prompted → parsed → tested → published → cleaned`；失败直接看到停在哪一步。
- **CLI（控制面）**：
  `ghw serve`（前台或 systemd）、`ghw status [--json]`、`ghw jobs`、`ghw job <id>`、`ghw retry <id>`、
  `ghw cancel <id>`、`ghw pause` / `ghw resume`（持久化开关）、`ghw doctor`（配置/DB/opencode/沙箱/GitHub 认证自检）、
  `ghw auth login-app` / `ghw auth pat`。
  管理接口只绑 127.0.0.1 或 Unix socket（0600），不暴露公网。
- **健康检查**：`GET /healthz`（进程存活）、`GET /readyz`（DB 可写、配置有效、认证可用、opencode 可达）。
- **`dryRun` 默认 true**：先只看日志与 task_events，再打开写回。

---

## 6. 领域模型与数据模型（SQLite / drizzle）

### 6.1 之前的模型哪里不优雅

- **Task 与 Attempt 混在一张 `jobs` 表**：`lease`、`session_id`、`directory`、`attempts` 是"一次执行"的属性，
  却和"要做什么"（kind / target / head_sha / dedupe_key）挤在一起。重试只能改同一行，历史执行与产物无处安放。
- **`issue_state` 是三种东西的拼盘**：issue 分类结果（读模型）+ ready 授权（安全聚合）+ 各种时间戳。
  W3 依赖它，却看不出哪列是"授权凭证"；TOCTOU 防护只能靠临时加 `authorized_body_hash` 列。
- **大量隐式状态机**：投递判定、执行步骤进度、发布顺序与发送中租约、授权撤销、标签移除、新修订取代旧任务、
  暂停/恢复、服务优雅关闭，全藏在 if/else 和 `status` 字符串里，没有统一合法转移与恢复语义。
- **写动作散落在工作流里**：dryRun、幂等标记、提交前查重、限流各自在 publish 逻辑里 if/else；
  "AI 提议、代码执行"没有在模型上留下痕迹，崩溃后的写意图不可恢复。
- **workflow 专属字段泄漏到表结构**：`head_sha` 只对 review 有意义，`branch` 只对 implement 有意义，
  `target_number` 对两者含义不同；加一种工作流就要加列/改索引。
- **幂等键是手拼字符串**：`review:{repo}#{pr}#{sha}` 散落在各处，无法编译期检查，也无法表达"这个键代表什么"。

### 6.2 核心概念（聚合与边界）

| 上下文 | 聚合 / 概念 | 拥有什么不变量 |
| --- | --- | --- |
| **Ingress** | `Delivery` | 同一 `delivery_id` 只落一次；判定结果 `accepted / ignored / rejected / duplicate` 为终态 |
| **Work** | `Task` + `TaskSpec` | 任务 = **要做什么**（不可变规格 + 目标 + revision + 去重键）；`pending → running → publishing → succeeded`，或 `failed / canceled / superseded` |
| **Work** | `TaskAttempt` + `AttemptStep` | 任务 = **一次执行**（租约、心跳、沙箱、工作区、会话、步骤观测）；同一 Task 同时最多一个 running attempt |
| **Authorization** | `ReadyGrant` | 授权只对当时的 `authorized_content_hash`（正文 + 授权时可信评论）生效；`active → consumed / stale / revoked / superseded`；与 Task 解耦 |
| **Knowledge** | `IssueProfile`（读模型/投影） | triage 结果的只读投影（intent/confidence/body_hash）；新鲜度是谓词（比较 hash），不设状态字段 |
| **Publication** | `PublicationIntent`（事务性 outbox） | 外部副作用 = 先落库的意图（幂等键 + 目标 + 顺序 + payload）；`pending → sending → sent`，或 `skipped / canceled / failed`，发送中有租约 |
| **Observability** | `TaskEvent` | 只追加的审计时间线，不参与状态判定 |
| **Infra** | `BudgetLedger` / `ReconcilerCache` / `ServiceMode` | 计费与对账缓存非领域聚合；`ServiceMode`（`running` / `paused`）控制是否领取新任务 |

**关系图**

```mermaid
flowchart LR
    D["Delivery<br/>（投递收据）"] -->|router| T["Task<br/>TaskSpec（不可变）"]
    T -->|1:N| A["TaskAttempt<br/>租约/沙箱/会话"]
    G["ReadyGrant<br/>授权（绑定 body_hash）"] -->|授权生成 / 校验| T
    P["IssueProfile<br/>triage 投影"] -.->|提供 intent| T
    E["TaskEvent<br/>审计时间线"] --- T
    T -->|事务内写入| O["PublicationIntent<br/>outbox（幂等键）"]
    O -->|publisher 串行限流执行| GH["GitHub / git push"]
```

**TaskSpec 是判别联合（zod 单一真相，持久化到 `spec_json`）**：

```ts
type TaskSpec =
  | { kind: "review";  pr: number; headSha: string }
  | { kind: "triage";  issue: number; bodyHash: string }
  | { kind: "ready";   issue: number; grantId: string; bodyHash: string };

// 幂等键由领域函数从 TaskSpec 生成，不手拼：
taskKey(spec): string
// review:{repo}#{pr}#{headSha} | triage:{repo}#{issue}#{bodyHash} | ready:{repo}#{issue}#{grantId}
```

**关键不变量**

1. `TaskSpec` 不可变；`revision` 标识输入快照（head SHA / content hash / grant id）。执行前重新 GET，
   若当前修订与规格不符：review 被新 head 取代；triage 旧内容作废；ready 授权标 `stale` 并拒绝执行。
2. 同一 `(dedupe_key, dry_run)` 同时只有一个 `pending/running/succeeded` 任务；
   重试是同 Task 下新建 `TaskAttempt`，不是重置 Task。
3. `ReadyGrant` 只有 `active` 才能生成/启动 ready 任务；一个 Grant 最多消费一次，消费后 `consumed`；
   正文变化即 `stale`，标签被移除即 `revoked`，新标签事件产生新 Grant（旧 Grant `superseded`）；均为终态。
4. 所有外部写动作只能通过 `PublicationIntent` 发生：先在事务内落意图，再交给 publisher。
   幂等键在 publication 层唯一；publisher 重放前按 marker/外部 ID 查重。dryRun 创建时即 `skipped`，不调用外部 API。
   同一 Task 的 intent 按 `seq` 顺序执行：只有前序均为 `sent/skipped` 才可领取；前序失败则后续 `canceled`。
   发送前再校验 TaskRevision 仍有效，否则 `canceled(stale)`，绝不向旧 revision 写入。
5. `PublicationAction` 是封闭联合，**类型系统里不存在 merge**。

**全部状态机总览（显式化原隐式状态）**

| 状态机 | 状态 | 合法转移 | 持久化 |
| --- | --- | --- | --- |
| `Delivery` | `accepted / ignored / rejected / duplicate`（终态） | 验签通过后一事务内一次性判定；坏签名不落库 | `deliveries.outcome` |
| `Task` | `pending / running / publishing / succeeded / failed / canceled / superseded` | 见 §5.3 图；`publishing` 等待 intent；新 revision → `superseded` | `tasks.status` |
| `TaskAttempt` | `running / succeeded / failed / expired / canceled` | 一次执行一个终态；重试新建 Attempt | `task_attempts.status` |
| `AttemptStep` | `pending / running / completed / failed / skipped` | 仅观测/耗时记录，**不做断点续跑**；Attempt 崩溃 → expired → 新 Attempt 重跑 | `task_attempt_steps` |
| `ReadyGrant` | `active → consumed / stale / revoked / superseded` | 见下图；终态不可回退 | `ready_grants.status` |
| `PublicationIntent` | `pending → sending → sent`；`pending → skipped/canceled`；`sending → pending/failed/canceled` | 租约领取；可重试失败/租约过期回 `pending`；顺序与 revision 校验 | `publication_intents.status` |
| `Sandbox`（资源） | `creating → preparing → ready → destroying → destroyed` | 任一步失败 → `destroying`；退出必销毁，孤儿由 reconciler 清理 | `task_attempts.sandbox_id` + steps |
| `ServiceMode` | `running ↔ paused` | `paused` 不领取新 Task / 不发送新 intent，已在跑的 Attempt 继续；SIGTERM 进入瞬态 draining：停止 ingress 与领取，收尾或释放租约 | `runtime_flags` |

**不建模为状态机**（避免造多余状态）：`IssueProfile` 新鲜度（hash 谓词）、预算余量（计数器派生）、
ETag 缓存（infra 缓存）、`TaskEvent`（只追加审计）。

**状态机图（其余聚合）**

```mermaid
stateDiagram-v2
    state ReadyGrant {
        [*] --> active: ready 标签事件（校验 actor）
        active --> consumed: ready 任务 succeeded
        active --> stale: authorized_content_hash 不符（正文/可信评论变化）
        active --> revoked: unlabeled / ready 标签移除
        active --> superseded: 新 ready 标签事件创建新 Grant
    }
    state PublicationIntent {
        [*] --> pending: 正常
        [*] --> skipped: dryRun
        pending --> sending: publisher claim（租约）
        sending --> sent: 外部写入成功
        sending --> pending: 可重试失败 / 租约过期（attempts < max）
        sending --> failed: 永久错误 / 重试耗尽
        sending --> canceled: 发送前 revision 已过期
        pending --> canceled: Task canceled/superseded 或前序 intent 失败
    }
    state Delivery {
        [*] --> accepted: 建 Task
        [*] --> ignored: 路由无匹配/被过滤
        [*] --> rejected: hook/sender 策略拒绝
        [*] --> duplicate: delivery_id 已存在
    }
    state ServiceMode {
        [*] --> running
        running --> paused: ghw pause
        paused --> running: ghw resume
    }
```

### 6.3 数据表（与聚合一一对应）

```sql
deliveries(
  delivery_id TEXT PRIMARY KEY,
  event TEXT NOT NULL, action TEXT,
  repo_id TEXT, repo_full_name TEXT,
  sender TEXT, sender_type TEXT, hook_id TEXT,
  received_at INTEGER NOT NULL,
  outcome TEXT NOT NULL,        -- accepted | duplicate | ignored | rejected
  reason TEXT, payload_hash TEXT
);

tasks(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,           -- review | triage | ready
  repo_id TEXT NOT NULL, repo_full_name TEXT NOT NULL,
  target_number INTEGER NOT NULL,
  revision TEXT NOT NULL,       -- head_sha | body_hash | grant_id
  spec_json TEXT NOT NULL,      -- TaskSpec（zod 校验后的判别联合）
  dedupe_key TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  dry_run INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  available_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,         -- pending | running | publishing | succeeded | failed | canceled | superseded
  result_json TEXT, reason TEXT, error TEXT,
  created_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE UNIQUE INDEX tasks_dedupe_active ON tasks(dedupe_key, dry_run)
  WHERE status IN ('pending','running','publishing','succeeded');
CREATE INDEX tasks_due ON tasks(status, available_at, priority DESC, created_at);

task_attempts(
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  attempt_no INTEGER NOT NULL,  -- 单调递增，同时充当 fencing token
  status TEXT NOT NULL,         -- running | succeeded | failed | expired | canceled
  lease_owner TEXT, lease_expires_at INTEGER, heartbeat_at INTEGER,
  run_fingerprint TEXT,         -- prompt/agent/model/镜像/config 的规范化哈希（可复现/审计）
  sandbox_id TEXT, workspace_path TEXT, branch TEXT, session_id TEXT,
  error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER,
  UNIQUE(task_id, attempt_no)
);
-- 状态转移一律 CAS：UPDATE ... WHERE id=? AND status=? AND attempt_no=?
-- 同一 Task 同时至多一个 running attempt
CREATE UNIQUE INDEX attempts_one_running ON task_attempts(task_id) WHERE status = 'running';

task_attempt_steps(
  attempt_id TEXT NOT NULL REFERENCES task_attempts(id),
  step TEXT NOT NULL,           -- provision | prepare | agent | parse | test | publish | cleanup
  seq INTEGER NOT NULL,
  status TEXT NOT NULL,         -- pending | running | completed | failed | skipped
  detail_json TEXT, error TEXT, -- 仅观测：耗时/摘要；不是断点续跑 checkpoint
  started_at INTEGER, finished_at INTEGER,
  PRIMARY KEY(attempt_id, step)
);

ready_grants(
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL, issue_number INTEGER NOT NULL,
  label_event_id TEXT NOT NULL UNIQUE,
  granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL,
  authorized_content_hash TEXT NOT NULL, -- body + 授权时点前可信评论
  status TEXT NOT NULL,         -- active | consumed | stale | revoked | superseded
  consumed_by_task_id TEXT, invalidated_reason TEXT
);

issue_profiles(
  repo_id TEXT NOT NULL, issue_number INTEGER NOT NULL,
  intent TEXT, confidence REAL, body_hash TEXT,
  decision_json TEXT, triaged_at INTEGER NOT NULL,
  PRIMARY KEY(repo_id, issue_number)
);

publication_intents(
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  seq INTEGER NOT NULL,         -- 同一 Task 内顺序依赖；只有前序 sent/skipped 才可领取
  kind TEXT NOT NULL,           -- review | labels | comment | push_branch | draft_pr
  idempotency_key TEXT NOT NULL UNIQUE,
  target_json TEXT NOT NULL,    -- repo / pr|issue / head / branch 等定位
  payload_json TEXT NOT NULL,   -- 已校验的 ReviewDraft / TriageDecision / Comment
  artifact_ref TEXT,            -- push_branch 用：CAS sha256（指向 artifacts）
  marker TEXT,                  -- body 内不可见标记
  status TEXT NOT NULL,         -- pending | sending | sent | failed | skipped | canceled
  attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
  available_at INTEGER NOT NULL DEFAULT 0,
  claim_epoch INTEGER NOT NULL DEFAULT 0, -- 每次领取 +1，fencing token
  lease_owner TEXT, lease_expires_at INTEGER,
  external_id TEXT, error TEXT,
  created_at INTEGER NOT NULL, sent_at INTEGER,
  UNIQUE(task_id, seq)
);
CREATE INDEX intents_due ON publication_intents(status, available_at);

-- 内容寻址制品库（patch/plan 等）；CAS 路径 <state>/cas/sha256/<sha256>
artifacts(
  sha256 TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  kind TEXT NOT NULL,           -- patch | plan | other
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);

task_events(task_id TEXT NOT NULL, attempt_id TEXT, seq INTEGER NOT NULL,
            ts INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT,
            PRIMARY KEY(task_id, seq));

budget(day TEXT NOT NULL, kind TEXT NOT NULL,
       runs INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, usd REAL NOT NULL DEFAULT 0,
       PRIMARY KEY(day, kind));

reconciler_cache(repo_id TEXT NOT NULL, endpoint TEXT NOT NULL,
                 etag TEXT, last_modified TEXT, updated_at INTEGER NOT NULL,
                 PRIMARY KEY(repo_id, endpoint));

runtime_flags(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
-- service_mode: running | paused 等运行期开关；dryRun 热切换也放这里
```

- 领域层只有纯函数与类型（`TaskSpec`、`TaskKey`、状态迁移函数、`PublicationAction` 白名单）；
  持久化用 drizzle 映射到上表；SQL 细节不出 adapter。每个状态机只由对应的领域转移函数改状态，
  转移必须是 **CAS**（`UPDATE ... WHERE id=? AND status=期望 AND fence=当前`），影响行数 0 即视为stale worker并放弃。
- `run_fingerprint` 记录影响产出的一切输入（prompt 版本、agent 定义、模型、沙箱镜像 digest、相关配置）的规范化哈希；
  产物可按 sha256 复现审计。注意它与业务幂等键不同：产品约束"同一 head 只评一次"由 `dedupe_key` 表达，
  fingerprint 不自动触发重跑（可配置手动 requeue）。
- **dryRun 隔离**：`(dedupe_key, dry_run)` 共同构成活跃唯一键；dryRun 跑通不挡正式运行（反之亦然）。
- 领取任务：在事务内匹配 `status='pending' AND available_at<=now`，建 `TaskAttempt(status=running)` +
  `AttemptStep` 行 + 设 `tasks.status='running'`；租约/心跳只写 `task_attempts`。
- Attempt 产出的 `PublicationIntent` 与任务推进在同一事务写入：有 pending intent → Task 进入 `publishing`；
  全部 skipped → 直接 `succeeded`。publisher 只领取 `pending` 且前序 seq 均为 `sent/skipped` 的 intent，
  用租约防并发发送；外部调用前先校验 Task revision，过期则 `canceled`。
- `task_attempt_steps` 只做观测，`task_events` 是审计；恢复时不接管旧容器/会话，直接结束为 `expired` 并起新 Attempt。
- **制品生命周期**：沙箱清理前先把校验后的 patch 写入 CAS（`<state>/cas/sha256/<digest>`）并挂到
  `publication_intents.artifact_ref`；制品保留到该 intent 进入终态，之后按引用/TTL 清理；cleanup 幂等
  （已不存在=成功），孤儿制品/容器/克隆由 reconciler 回收（类 Kubernetes finalizer + GC）。
- WAL 模式、`busy_timeout`、外键开；写事务短。迁移由 drizzle-kit 生成、启动时迁移器执行；迁移前自动备份。
- 大 payload 不长期存库；`deliveries`/`task_events` 可按 TTL 清理（如 7 天）。
- CLI 文案里仍可叫 "job"，但领域与表统一用 Task / Attempt，避免两套词混用。

> 与现有 schema 的差异：jobs 拆为 tasks + task_attempts；issue_state 拆为 issue_profiles（投影）+ ready_grants（授权）；
> 新增 publication_intents（outbox）；`deliveries` 去掉 `via`；`ready_epoch` 由 grant id 取代。

---

## 7. 配置草案

```jsonc
{
  "server": { "host": "127.0.0.1", "port": 8080, "path": "/webhooks/github", "maxBodyBytes": 5242880 },
  "github": {
    "app": { "appId": 12345, "privateKeyFile": "/run/credentials/ghw.service/github-app.pem",
             "installationId": 67890, "webhookSecretFile": "/run/credentials/ghw.service/webhook-secret" },
    // 或兼容模式："auth": { "patEnv": "GHW_GITHUB_TOKEN" }
    "botLogins": ["ghw-bot[bot]"],
    "ignoreLogins": []
  },
  "opencode": {
    "agents": { "review": "gh-review", "triage": "gh-triage", "implement": "gh-implement" }
    // 所有工作流统一 sandbox-server：每任务在沙箱内起临时 opencode serve，不再支持共享宿主 server
  },
  "sandbox": {
    "driver": "docker",             // 默认 docker（rootless 优先）；podman | microvm | host（host 仅只读工作流）
    "image": "ghw-sandbox:latest",  // 仓库可在 repos.<name>.sandbox 覆盖
    "network": "none",              // agent 容器固定 --network none；仅 UDS modelProxy
    "prepareEgressAllowlist": ["registry.npmjs.org"], // prepare 容器经域名白名单代理（CONNECT 校验）
    "prepareProxy": { "mode": "bridge", "port": 0 },  // 或 uds；仅 prepare 使用
    "modelProxy": { "enabled": true, "socket": "per-task-uds", "upstream": "${MODEL_BASE_URL}",
                    "streamUsage": "auto-inject" }    // OpenAI 兼容注入 stream_options；Anthropic 汇总 events
  },
  "ingress": {
    "tunnel": "cloudflared",        // 推荐：cloudflared tunnel 转发到 127.0.0.1:8080；tunnel 由用户配置
    "publicBaseUrl": "https://ghw.example.com"
  },
  "reconcile": { "enabled": true, "intervalMs": 300000, "lookbackDays": 3 },
  "repos": {
    "you/your-repo": {
      "baseBranch": "main",
      "source": { "remote": "https://github.com/you/your-repo.git" }, // 或 localPath 作为 clone 缓存
      "sandbox": { "image": "ghw-sandbox-node22:latest",
                   "prepareCommand": "bun install --frozen-lockfile",
                   "allowedProtectedPaths": [] }, // 默认拒绝修改 .github/workflows/** 等；确需放行才显式列出
      "testCommand": "bun test",
      "review": { "enabled": true, "maxChangedFiles": 40, "maxDiffLines": 4000, "minSeverity": "minor" },
      "triage": { "enabled": true, "minConfidence": 0.6, "createMissingLabels": false,
                  "labels": { "bug": {}, "enhancement": {}, "question": {}, "documentation": {} },
                  "fallbackLabel": "needs-triage" },
      "ready": { "label": "ready", "allowedPermissions": ["admin", "write"], "allowedUsers": [],
                 "implement": { "enabled": true, "ackComment": true, "runTests": true } }
    }
  },
  "limits": { "concurrency": 1, "queueMax": 200, "perJobUsd": 1.0, "dailyUsd": 10.0,
              "perJobTokens": 2000000, "dailyTokens": 20000000, "maxAttempts": 2,
              "writeMinIntervalMs": 1200, "reviewTimeoutMs": 600000, "implementTimeoutMs": 1800000 },
  "dryRun": true
}
```

启动时全量校验（zod）：缺少 secret/私钥/token、agent 不存在、沙箱不可用而 implement 开启、未知配置键 ⇒ 启动失败
（fail-fast）；`ghw doctor` 给出修复建议。`dryRun`、`logLevel` 改为可由控制面热切换（写库并通知 worker）。

---

## 8. 目录结构（建议）

```
src/
  cli/                     # ghw 子命令、参数解析、输出格式化
  app/                     # 组合根：加载配置、装配 adapter、启动/优雅关闭
  domain/                  # 纯函数，无 I/O
    route.ts               # 事件 → 任务种类/幂等键
    workflow/              # 每个工作流的定义（步骤、超时、重试分类）
    output/                # zod 契约 + 解析
    policy/                # 准入、标签闭集、路径/权限策略（与执行解耦）
  application/             # 用例编排
    ingest.ts              # 投递 → 事务入队
    enqueue.ts             # 统一入队（webhook 与 reconciler 共用）
    orchestrator.ts        # worker 池、租约、步骤推进、收尾
    reconcile.ts           # 期望状态规划器（纯规划 + 执行）
    publish.ts             # 写回用例（幂等检查 + 写队列）
  ports/                   # 接口定义（GitHub / Agent / Sandbox / Workspace / Store / Clock）
  adapters/
    http/                  # Bun.serve 接收器 + admin 路由
    github/                # Octokit、App/PAT 认证、Pulls/Issues、限流
    opencode/              # @opencode/client 会话封装、SSE 事件
    sandbox/               # podman/docker/bwrap 驱动
    workspace/             # 独立克隆/patch 校验/分支/push/test
    store/                 # drizzle schema、迁移、repository
  observability/           # logger、脱敏、task_events、metrics
docs/                      # 本提案、ADR、使用手册
test/                      # 纯函数单测、adapter 契约测试、fakes、注入语料、崩溃恢复
```

依赖方向：`cli/app → application → domain + ports`；`adapters → ports`。`domain` 不 import 任何 I/O。

---

## 9. 被否决的备选

| 备选 | 为什么不做 |
| --- | --- |
| 继续用 opencode 插件宿主（单进程内跑全部） | 生命周期不由我们控制（懒加载/按 location/多实例）、无法提供 7×24 入口、token 与 agent 同进程、钩子作用域脆弱 |
| 保留未公开的 `webhook-forwarder` 转发通道作为默认入口 | 预览能力随时可能失效、每 repo 一人、启动清扫破坏他人 hook、清理窗口漏事件；官方推荐公网 webhook + 补投 |
| 只用 webhook 不加对账 | GitHub 不重投、事件乱序、停机即丢；webhook 仅作快速路径，对账保证收敛 |
| worktree 当安全边界，宿主跑测试与 agent shell | 不可信代码/注入可直接读宿主密钥、改宿主配置、外联；必须沙箱 |
| 用命令黑名单 + 提示词护栏替代沙箱 | 黑名单可绕过；提示词不能当访问控制；纵深防御可保留，但不能当主防线 |
| GitHub App 太重、只用 PAT | 对长期自动化官方明确不推荐；PAT 身份混同、权限过宽、长寿命。保留为兼容模式 |
| Temporal / Kafka / Postgres / 微服务 | 单用户本地场景是过度设计；SQLite + 单 daemon 已满足，升级路径清晰 |
| 自建 CRDT/事件溯源 | 不需要；状态机 + 幂等 + 对账足够 |

---

## 10. 迁移路径与里程碑

不要求一次性重写全部代码；现有纯函数（路由、输出解析、策略表、prompt 包装）与测试语料可迁移复用。

| 阶段 | 内容 | 退出标准 |
| --- | --- | --- |
| **P0 技术验证（1–2 天）** | ① daemon 通过 `@opencode/client` 驱动沙箱内临时 opencode serve；② Docker 双容器：prepare 经**域名白名单 CONNECT 代理**装依赖 → 销毁 → agent `--network none` + UDS modelProxy；③ 流式 usage 采集（OpenAI `stream_options.include_usage` / Anthropic events）非 0；④ patch 持久化 → 清理沙箱 → publisher 应用干净克隆推送；⑤ 受保护路径/symlink 校验拒绝用例；⑥ GitHub App + cloudflared tunnel | 六个 spike 都有可复现脚本；确认域名代理生效、UDS 可用、usage 能实时累加、cleanup 后推送仍可用 |
| **P1 骨架** | 配置校验、SQLite 迁移、webhook 接收器（验签/事务/202）、队列租约、CLI status/doctor、日志 | 真实 webhook 签名测试 + 崩溃重启后任务不丢 |
| **P2 W1 review** | 沙箱只读快照、契约解析、行内定位、dry-run、幂等写回 | dry-run 对比真实 PR；重复投递只评一次 |
| **P3 W2 + W3** | triage + ready（授权校验、沙箱实现、沙箱测试、daemon 推送、草稿 PR、预算闸门） | 测试仓库端到端；注入语料零写回泄漏 |
| **P4 收敛与加固** | Reconciler、重试/错误分类、孤儿清理、App 模式文档、控制面热切换、故障演练（断网/杀进程/令牌过期） | 漏投/乱序/重启演练通过 |
| **P5 切换** | 新 daemon 接管 `.opencode` 配置；旧插件代码移入 `legacy/` 或归档分支；保留配置迁移工具 | 旧链路停用，一周无回归 |

### 10.1 已确认的决策（2026-12-17）

1. **沙箱运行时**：默认 **Docker**（rootless 优先）；host 模式仅允许只读工作流，implement 禁用。
2. **Webhook 入口**：使用 **cloudflared tunnel** 转发到本机回环端口，daemon 不直接暴露公网。

---

## 11. 与现有设计对照（保留 / 改变）

| 主题 | 现有 | 新设计 |
| --- | --- | --- |
| 宿主 | opencode 插件内单进程 | 独立 daemon + 沙箱执行面 |
| 入口 | 自开端口 + 未公开转发通道 | HTTPS webhook（GitHub App）+ 定期对账 |
| 漏事件 | 接受漏事件，人工 retry | Reconciler 自动收敛；webhook 只是提示 |
| 身份 | 个人 PAT | GitHub App（默认）/ PAT（兼容） |
| 凭据隔离 | 同进程 + 黑名单/白名单钩子 | 进程 + 沙箱边界；沙箱内无凭证；令牌仅 daemon |
| 工作目录 | git worktree（宿主主仓库共享 .git） | 独立本地克隆（不共享宿主 .git） |
| 测试命令 | 宿主执行 | 断网沙箱执行 |
| 护栏 | 按 location 注册 hook + 激活闸门 | opencode 持久 agent 配置 + 沙箱 + 纯策略函数 |
| 预算熔断 | 轮询会话 usage 后 interrupt | modelProxy 实时解析 usage + 429，轮询兜底 |
| dryRun | 同一去重索引 | `dry_run` 列隔离，不挡正式运行 |
| 对账 | 无 | ETag 条件请求 + 授权 body_hash 绑定 |
| 权限校验 | 一部分靠钩子时机 | 配置在启动时校验；沙箱不可用禁用 implement |
| 队列 | 原子领取，无租约心跳 | 租约 + 心跳 + available_at + 错误分类 |
| 数据 | deliveries/jobs/job_events/budget/issue_state | tasks/attempts 分离、ReadyGrant、IssueProfile 投影、PublicationIntent outbox、reconciler_cache |
| 输出契约 | JSON fenced block | 保留，zod 单一真相 |
| 写回 | 白名单 + 串行限流 + 标记 | 保留，集中到 publish 用例 |
| 永不 merge / dryRun / 人工闸门 | 有 | 保留并强化 |

---

## 12. 参考

- GitHub Docs — [Best practices for using webhooks](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks)
- GitHub Docs — [Handling failed webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)
- GitHub Docs — [Redelivering webhooks](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)
- GitHub Docs — [Deciding when to build a GitHub App](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/deciding-when-to-build-a-github-app)
- GitHub Docs — [Best practices for creating a GitHub App](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app)
- GitHub Docs — [Generating an installation access token for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
- GitHub Docs — [Keeping your API credentials secure](https://docs.github.com/en/rest/authentication/keeping-your-api-credentials-secure)
- NVIDIA Technical Blog — [Practical Security Guidance for Sandboxing Agentic Workflows](https://developer.nvidia.com/blog/practical-security-guidance-for-sandboxing-agentic-workflows-and-managing-execution-risk/)
- Claude Code Docs — [Securely deploying AI agents](https://code.claude.com/docs/en/agent-sdk/secure-deployment)
- [Designing Execution Boundaries for Coding Agents](https://woliveiras.com/posts/coding-agent-execution-boundaries/)
- [Sandbox a Coding Agent — Isolation, Least Privilege & Egress](https://prodogon.com/journeys/sandbox-a-coding-agent/)
- 本仓库一手事实：`docs/research/2026-10-16-opencode-v2-github-webhook.md`（opencode v2 插件与 Client API）

---

## 13. 评审修订记录（2026-12-17）

| 评审项 | 处置 | 落点 |
| --- | --- | --- |
| 1. worktree 挂载破坏 Git / 共享 `.git` 逃逸 | 改用 `git clone --local --no-hardlinks` 独立克隆；不挂宿主 `.git` | §0、§4.2、§5.4、§5.5、§6 |
| 2. daemon 侧 git commit/push 的 symlink / hook / config 投毒 | 沙箱只产出 diff；daemon 校验路径与 symlink 后应用到干净克隆；git 强制禁用 hooks/fsmonitor；推送前扫描 | §5.5 |
| 3. `--network none` 与 modelProxy 矛盾 | 默认无网 + 任务专属 UDS 代理（容器内本地转发）；备选隔离网桥 + 防火墙；P0 必验 | §5.5、§7、§10 |
| 4. 离线沙箱缺依赖 / 多语言环境 | per-repo 镜像；`prepare`（沙箱内装依赖，可白名单出口）→ 断网 `agent` → 离线测试 | §5.4、§5.5、§7 |
| 5. `ready` 授权 TOCTOU | 绑定 `authorized_body_hash` 与标签事件时间；执行前比对，正文被改则拒绝并要求重新授权 | §5.4、§6 |
| A. 预算熔断移至 modelProxy | 代理解析 usage 实时累加，超限 429 断开；会话轮询兜底 | §5.3、§5.5 |
| B. dryRun 与正式运行去重隔离 | `jobs.dry_run` 列 + 两部分唯一索引 | §5.3、§6 |
| C. Reconciler 省配额 | `reconciler_cache` 存 ETag/Last-Modified，条件请求 304 免费 | §5.2、§6 |
| 决策：沙箱默认 Docker；入口 cloudflared tunnel | 已确认并写入配置与架构 | §5.1、§7、§10.1 |
| 领域模型审查：Task/Attempt 混表、issue_state 拼盘、写动作不入模型、幂等键手拼 | 重构为 Task + TaskAttempt、ReadyGrant、IssueProfile 投影、PublicationIntent outbox、类型化 TaskSpec/TaskKey | §5.3、§5.4、§6 |
| 隐式状态机审查 | 全部显式化：Delivery 判定、Task/Attempt/AttemptStep、Task 新增 publishing/superseded、ReadyGrant 增加 revoked、PublicationIntent 增加 sending 租约与 seq 顺序依赖、Sandbox 生命周期、ServiceMode；IssueProfile/预算/缓存明确不设状态机 | §5.2、§5.3、§5.7、§6 |
| prepare→agent 断网无法动态切换、Docker 无域名白名单 | 改为双容器共享克隆：prepare 容器经域名白名单 HTTP/HTTPS CONNECT 代理，销毁后起 `--network none` agent 容器；纳入 P0 | §5.4、§5.5、§7、§10 |
| diff 校验漏受保护路径/未追踪文件 | `git add -A` + `git diff --binary <baseSha>`；默认拒绝修改 `.github/workflows/**`、`.github/actions/**`、`.gitmodules`、`.gitattributes`（显式配置才放行） | §5.5、§7 |
| ReadyGrant 未覆盖评论区 TOCTOU | `authorized_content_hash` 覆盖 issue.body + 授权时点前的可信评论；W3 只喂这份快照，变化即 stale | §5.4、§6 |
| Reconciler 补建 Grant 缺 actor/时间 | 回溯 issue events/timeline 的最近 `labeled(ready)` 事件并核验 actor/时间；无法确认则标记需人工重打标签，不盲目签发 | §5.2 |
| push_branch 与沙箱清理生命周期冲突 | 校验后的 patch 先持久化到制品目录并挂到 `publication_intents.artifact_ref`；intent 终态后再清理 | §5.3、§5.5、§6 |
| AttemptStep 过度设计成断点续跑引擎 | 降级为纯观测/耗时记录；Attempt 崩溃直接 expired + 清理 + 新 Attempt 重跑 | §5.3、§6 |
| opencode 双模式（sdk / sandbox-server） | 删除 sdk 共享 server 路径，统一每任务沙箱内临时 opencode serve | §4.3、§5.5、§7 |
| modelProxy 流式 usage 为 0 的坑 | OpenAI 兼容注入 `stream_options.include_usage`、Anthropic 汇总 `message_start/message_delta`；纳入 P0 | §5.3、§7、§10 |
| 跨领域审视（plan/apply、controller、CAS、fencing、let-it-crash、saga/outbox） | 引入 run_fingerprint、CAS 制品库、fencing token + CAS 转移、finalizer 式幂等回收；明确业务幂等键 ≠ 缓存 key | §5.3、§6、§14 |

---

## 14. 跨领域借鉴与最优解

把"任务编排 + 外部副作用 + 不可信执行 + 人工授权"拆开看，其他领域已有成熟答案。不是照搬框架，而是取它们的**不变量**：

| 领域 / 模式 | 成熟机制 | 本项目采用 | 不采用 / 为什么 |
| --- | --- | --- | --- |
| **IaC：Terraform plan/apply** | 保存的 plan 是含配置/状态快照的不可变制品；apply 比对 state serial/lineage，状态变了就报 `Saved plan is stale`，要求重新 plan；plan-only 即干跑 | **Task 结果 = 不可变 plan**（结构化结果 + CAS patch + revision）；`PublicationIntent` 只 apply 这个确切制品；revision/内容哈希不符 → `superseded` / `canceled`；dryRun = 只生成 plan 不 apply | 不引入 Terraform 式全局 state 文件与锁；单 SQLite 事务 + 业务 dedupe 已覆盖 |
| **Kubernetes controller** | 期望状态（spec）与观测状态（status）分离；level-triggered reconcile；`observedGeneration` 区分旧状态；finalizer 保证外部资源清理；cleanup 幂等 | TaskSpec 不可变 / Task 状态可变；Reconciler 每轮读当前真相；状态转移 CAS；沙箱/克隆/制品用 finalizer 式幂等回收 + reconcile 清扫孤儿；`status + reason + task_events` 报告观测 | 不引入 CRD / 全套 conditions / informer 缓存；单进程不需要 |
| **构建系统：Bazel / Nix** | action key = 影响产出的一切输入（命令行、输入摘要、工具版本）的摘要；action cache 元数据与内容寻址存储（CAS）分离，制品按 sha256 自校验 | `task_attempts.run_fingerprint` 记录 prompt/agent/model/镜像/配置哈希（可复现、审计）；patch/plan 存 CAS（sha256 寻址、校验、引用回收）；**业务幂等键与 fingerprint 分开**：产品要求"同一 head 只评一次"由 dedupe_key 管，fingerprint 不自动触发重跑 | 不追求构建级 hermetic 可复现；模型输出本就不确定，fingerprint 只用于审计/排障/可选重跑 |
| **分布式锁 / 租约** | lease 只保活性；安全性靠单调递增 **fencing token**，资源端原子拒绝旧 token（Kleppmann） | `attempt_no` 与 `PublicationIntent.claim_epoch` 作为 fencing token；所有状态转移用 CAS（`WHERE status=当前 AND fence=当前`）；租约过期的旧 worker 复活也写不进新状态 | GitHub API 不支持 fencing token → 外部写只能"单一 publisher + 发送前查标记 + 受限重试"，残余重复窗口如实记录 |
| **持久化执行（Temporal/DBOS）vs Erlang/OTP** | Temporal: 保存历史、确定性重放；OTP: "let it crash"，监督者重启，不修补半死进程 | 采用 **OTP 式重启**：Attempt 崩溃/租约过期 → `expired` → 清容器 → 新 Attempt 重跑；发布失败由 outbox 承担，不重跑 agent | 不引入 Temporal/工作流引擎/断点续跑；临时容器与 opencode 会话无法可靠接管 |
| **Saga / 流程管理器** | 长事务拆成本地事务序列，失败补偿；不依赖分布式事务 | `PublicationIntent` 按 `seq` 顺序执行；前序失败 → 后续 `canceled`；制品先持久化再清理沙箱；外部部分成功（如 branch 已推、PR 失败）保留可见状态并重试 PR | 不做 2PC；默认不自动删分支/回滚（破坏性补偿需显式配置）；draft PR 本身就是安全回滚边界 |
| **Stripe / 消息系统：inbox-outbox** | 投递收据唯一约束 + 事务 outbox + 幂等消费者；不承诺 exactly-once，只承诺 effectively-once | `deliveries` 作 inbox（PK）；`publication_intents` 作 outbox（唯一幂等键 + marker + 发送前查重）；写动作全部先落库再执行 | 不宣称 exactly-once；GitHub 无幂等键，由标记查重 + 单 publisher 收敛 |
| **访问控制 / capability** | 授权是绑定到资源内容的不可伪造能力，突变即失效；confused deputy 防护 | `ReadyGrant` 绑定 `authorized_content_hash` + `label_event_id` + actor；终态不可回退；正文/可信评论变化即 `stale`；标签移除即 `revoked` | 不做签名 token/独立授权服务；单用户本地 DB 足够 |
| **状态机（Harel statecharts）** | 显式状态集合 + 守卫转移 + 层级状态，避免散落布尔标志 | 领域纯函数转移表 `transition(state, event) => next | invalid`；转移用 CAS 落库；单测覆盖非法转移与属性测试 | 不引入 XState 等运行时依赖 |

### 14.1 由此得到的最优组合

> **期望状态驱动（K8s）+ 不可变计划与内容寻址制品（Terraform/Bazel）+ 租约围栏（分布式系统）+ 事务 outbox/inbox（消息系统）+ 让崩溃重跑（OTP）+ 内容绑定授权（capability）**

落到实现上的 6 条硬规则：

1. **Plan 不可变、Apply 精确**：任务成功即产出一个 plan（结果 + patch sha256 + revision）；发布只能 apply 它，
   revision 变了就作废（Terraform stale plan）。
2. **一切状态转移带 CAS 围栏**：`UPDATE ... WHERE id AND status=expected AND fence=current`；旧 worker/旧 publisher
   不可能覆盖新持有者（fencing token）。
3. **制品进 CAS**：patch/plan 按 sha256 存、按摘要校验、按引用回收；沙箱 cleanup 与发布解耦（Bazel CAS）。
4. **Fingerprint 只用于可复现与审计**：`run_fingerprint` 记全输入，但业务幂等仍由 `dedupe_key` 决定，
   不因 prompt/model 升级意外重跑已评过的 head（Bazel action key 与产品语义分离）。
5. **清理是 finalizer 不是流程步骤**：sandbox/clone/artifact 的回收幂等（不存在=成功）、可重试、由 reconciler 兜底，
   不依赖业务任务恰好走到 cleanup（K8s finalizer）。
6. **不建重型工作流引擎**：失败重启在 task 级重来，outside side effects 用 outbox 幂等推进；
   只有当出现跨天、多参与者、强补偿需求时才考虑 Temporal 类引擎（OTP let-it-crash）。

**参考**

- Terraform: [plan command](https://developer.hashicorp.com/terraform/cli/commands/plan)、[Saved plan is stale 讨论](https://discuss.hashicorp.com/t/question-on-error-saved-plan-is-stale/52912)
- Kubernetes: [Finalizers](https://kubernetes.io/docs/concepts/overview/working-with-objects/finalizers/)、[API conventions: spec/status & observedGeneration](https://github.com/kubernetes/community/blob/main/contributors/devel/sig-architecture/api-conventions.md)
- Bazel: [Remote Caching (Action cache + CAS)](https://bazel.build/remote/caching)、[Hermeticity](https://bazel.build/basics/hermeticity)
- Fencing: [Martin Kleppmann — How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
- 其余为常见工程模式：transactional outbox / idempotent consumer、Saga、Erlang/OTP supervision、Harel statecharts。
