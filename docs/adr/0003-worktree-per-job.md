# ADR 0003：每任务一个隔离工作树

- 状态：已采纳
- 日期：2026-10-16
- 相关：设计 `docs/design.md` §7 / §8.4 / §9.1

## 背景

评审需要读真实代码（不只是 diff），实现需要改代码并跑测试。若直接在用户的工作目录里操作，会切分支、写文件、污染未提交的改动；若只用 diff 文本，评审质量受限。

## 决策

每个任务供给一个**独立 git worktree**：

- 路径固定在 `~/.local/state/opencode-github-webhook/worktrees/<repo>/<job>`，用户主工作区只作为 git 源（或在配置里用 `localPath` 复用本地克隆）。
- 会话的 `location.directory` 指向该工作树；agent 的全部读写都发生在其中。
- 评审任务在工作树内落盘 `.ghw/pr.diff` 与 changed-files，agent 只读（`read/grep/glob`）。
- 实现任务在工作树内新建分支 `gh-bot/issue-<n>`，由写回层推分支并开**草稿** PR。
- 任务结束回收工作树（`git worktree remove` + `prune`），并清理过期目录。

## 后果

正面：爆炸半径限定在一个临时目录；多个任务互不干扰；用户的主工作区不被切分支、不被写。

代价：每个任务需要一次 fetch/worktree 开销；每个工作树目录都会加载一个插件实例（见 ADR 0001 的 E-6），`setup` 必须廉价、幂等。

## 未决

- 删除工作树目录后实例是否被释放（设计 §15 Q10）。
- 工作树回收的具体时机与失败处理（M1 实现时定）。
