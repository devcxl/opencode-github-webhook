# ADR 0002：AI 提议、代码执行（凭证纪律）

- 状态：已采纳
- 日期：2026-10-16
- 相关：设计 `docs/design.md` §5.3 / §5.5 / §8

## 背景

issue/PR 正文、评论、diff、仓库文件都是**外部不可信输入**。OWASP LLM01:2025 明确指出间接注入来自外部内容，且"无法保证存在万无一失的防御"。同时本系统要执行写动作（评审、打标签、发评论、推分支、开草稿 PR）。

## 决策

1. **agent 永远不持有 GitHub 凭证**，也不直接调用 GitHub API。
2. agent 只输出**结构化 JSON**（review / triage / implement 三种契约），由代码解析、校验、再执行写动作。输出字段只作为数据使用，绝不参与拼接 shell 命令，绝不改变"写什么、写给谁"。
3. **凭证只在写回层被读取**：token 来自进程 env，`git push` 用 `http.extraheader` 临时注入，不写入 remote URL、不写 `.git/config`、不进日志（日志按字段名自动脱敏）。
4. **写动作白名单，永不 merge**：`PUT /merge`、`POST /pulls/{n}/merge`、`gh pr merge` 在本项目不存在。
5. 无人值守 ⇒ 我们的 agent 不产生 `ask` 权限规则；收到 `permission.asked` 事件一律 `reject` 兜底。

## 后果

正面：注入即使成功，攻击面被限制在"agent 的输出内容"上——而输出要经过 schema 校验，且最终动作由代码在受控的端点集合里执行。

代价：agent 的表达能力受契约约束（例如不能自由决定评论格式），需要一次额外的解析与纠错步骤。

## 证据

- 官方文档：OWASP LLM01:2025 的缓解项 4/5/6（最小权限、高风险操作需人工批准、隔离并标记外部内容）。
- 实测：插件可见进程 env（E-5）⇒ 因此不能靠 env 隔离，必须靠"token 不进 prompt/不进 session env/不进日志 + 输出契约"。
- 实测：`shell.hook("create.before")` 没有 agent 上下文（C10）⇒ 无法按 agent 剥离 shell env，这条限制正是把凭证限制在写回层的原因。

## 补充（M5，2026-10-16）

"凭证只在写回层被读取"这条在 M5 之后需要放宽为**两个读取点**：

1. **写回层**（原决策）：GitHub API 调用、推分支、发布产物；
2. **转发通道拨号**（ADR 0004）：连 GitHub 的 dev webhook 事件流时，token 作为 `Authorization` 头随 WebSocket 握手上行。

第 2 点不改变本 ADR 的实质——token 依然不进 prompt、不进会话、不进日志；它只是证明"凭证隔离"不能靠"只有一个模块读它"来实现，而要靠"任何读取点都不打印、不转发给模型"。`docs/design.md` §5.5 已同步。
