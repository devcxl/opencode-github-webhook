# M3 验收记录：ready 流程（实现/答复）+ 对账 + 预算闸门

对应票：[#9 spec](https://github.com/devcxl/opencode-github-webhook/issues/9)（已关闭），子票 #11–#16。
本文件是 M3 阶段的**汇总验收记录**：各票的完整证据与真机时间线保留在对应 issue 的收官评论里（链接见下），
本文件给出可复现的结论与由真机驱动的关键修正。契约与设计取舍见 [../design.md](../design.md) §7–§9。

## 子票与收官证据

| 票 | 交付 | 收官评论 |
| --- | --- | --- |
| #11 | 抽出可复用分类步骤（prefactor，写 intent/confidence/body_hash） | [#11 comment](https://github.com/devcxl/opencode-github-webhook/issues/11#issuecomment-6208898703) |
| #12 | `ready` 授权路由（权威权限查询）+ 提问类答复闭环 | [#12 comment](https://github.com/devcxl/opencode-github-webhook/issues/12#issuecomment-6209157098) |
| #13 | 预算闸门：单任务 + 当日，美元/token 双口径 | [#13 comment](https://github.com/devcxl/opencode-github-webhook/issues/13#issuecomment-6209374464) |
| #14 | 对账：纯规划器 + 宿主定时器（漏事件补偿） | [#14 comment](https://github.com/devcxl/opencode-github-webhook/issues/14#issuecomment-6212682985) |
| #15 | implement 本地闭环（工作树/分支/真实测试/dry run） | [#15 comment](https://github.com/devcxl/opencode-github-webhook/issues/15#issuecomment-6210289630) |
| #16 | 发布产物：推分支 + 草稿 PR + ack/说明评论（**绝不 merge**） | [#16 comment](https://github.com/devcxl/opencode-github-webhook/issues/16#issuecomment-6211939529) |

## 结论摘要

| 能力 | 验收结论 |
| --- | --- |
| 授权 | 打 `ready` 标签后做**权威权限查询**（`GET /collaborators/{login}/permission`，默认 `admin`/`write`）；未授权时**零会话、零写回**。真机时间线：`actor → fetched-issue → authorized devcxl (admin) → intent` |
| 答复 | 提问类在隔离检出里读代码/文档后答复，真机在 issue 上产出真实评论（内容引用了具体文件与行号） |
| 实现 | 隔离工作树 + `gh-bot/issue-*` 分支 → agent 提交 → **真实测试命令**（净化环境）→ 推分支 → 草稿 PR（真机产物 PR #19，验收后已清理） |
| 幂等 | 业务键 `ready:<repo>#<n>@<body_hash>`：改正文=新授权；标记查重防重复评论；分叉推送被拒且不开 PR |
| 预算 | 单任务/当日 × 美元/token；超限中断会话并留说明评论（真机：`budget-exceeded 8718 > 1000 tokens → expired/budget`，issue #17 上有真实说明评论） |
| 对账 | 停机期间改动的 PR 在重启后**自动补评**（真机：`planned:["review#1 (unreviewed-head:e5c2be5)"] → queued → published review`）；已处理过的键不再重排 |

## 由真机证据驱动的修正（都已落进代码与测试）

1. **durable 事件晚于 idle**（M2 发现，M3 固化）：正文必须按 `assistantMessageID` 变化等待，不能只等 idle。
2. **`expired` 不再重排**（#13 真机）：第一版对 `expired` 一律重试，结果预算中止被重跑一遍、白烧 16k tokens；
   现在只有 `session-timeout*` 才重排。
3. **终态一律不重排**（#14 真机）：初版把"已有任务"定义为 `queued/running/succeeded`，`failed/expired/skipped` 会被
   每个对账周期重新入队——无人监管的花钱回环。现在**任何状态都算已处理**，重来要走 RPC `retry` 或改正文（新业务键）。
4. **对账不能凭"标签还在"开工**（#14 设计）：找不到打标签者（timeline 解析）就跳过并记 `no-label-actor`；
   补齐后才把 `sender.login` 传给 ready 处理器（M4 期间补的遗留）。
5. **激活闸门 + 对账**（M3 贯穿）：会话目录对应的插件实例必须先 active 再 prompt（`guard-active` 阶段），
   否则首个模型请求会在没有护栏的情况下跑。

## 与 spec 的刻意偏离

- `ready` 授权改用**权威权限查询**而不是 payload 的 `author_association`（payload 里根本没有该字段，且 payload 可伪造）。
- 预算闸门增加 **token 口径**：本机 provider 不上报美元成本，只有 token 口径能真正止付。
- 解析器不再要求 JSON 围栏（无围栏时做平衡括号扫描，仍过 schema 校验），真机上模型常省略围栏。

## 待办（已交给后续阶段）

- 外联命令拦截：实现类会话有 `shell`，需要按调用拦截（`execute.before`）——**M4（#10）已完成**，见 [m4-acceptance.md](m4-acceptance.md)。
- 实现类会话的端到端"自然收敛"：真机出现过跑满 26 分钟仍未收敛的情况（模型速度问题，非流程缺陷）；发布接线由
  #16 的真实 git 单测覆盖，草稿 PR 用真实发布模块驱动。

## 复现

- 各票评论里含逐条命令与真机日志摘录；本机联调通道见 [live-forwarding.md](live-forwarding.md)。
- 全量回归：`bun test` + `bun run typecheck`（当前 250 测试）。
