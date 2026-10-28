# ADR 0001：单进程、插件宿主

- 状态：已采纳（M0 落地）
- 日期：2026-10-16
- 相关：设计 `docs/design.md` §2 / §2.1；实验 `docs/design.md` 附录 C

## 背景

系统需要接收 GitHub webhook，并驱动 opencode 会话完成 PR 评审、issue 分类、`ready` issue 的实现或答复。

第一版设计把这套逻辑放在一个独立的常驻进程（daemon）里，插件只做护栏；理由是"接收端必须 7×24 在线"。随后实测推翻了这个理由的强度：

- 插件进程**可以**自开监听端口，能读到原始 body 与 `X-Hub-Signature-256`，并用官方测试向量通过 HMAC-SHA256 校验（E-1）。
- 插件按 location 懒加载：`GET /api/plugin`、`GET /api/agent` 这类查询会触发，**发 prompt 也会触发**；只建会话不触发（E-2 / E-6）。
- 用户的使用前提是：opencode 常驻（仅更新/重启中断）、单用户、只需评审意见。

## 决策

采用**单进程、插件宿主**：插件内部自开监听端口收 webhook，并在同一进程内用 `ctx.session.*` 驱动会话。job 逻辑放在 `core/`，与宿主解耦；宿主差异压缩在 `host/` 的少数文件里。

## 后果

正面：

- 没有第二个进程、没有服务发现、没有 Basic Auth；调用 opencode 是进程内调用。
- 关卡只剩一个端口（默认 `127.0.0.1:8080`），接收端只做"验签 + 落库 + 202"。

代价（明确接受，见设计 §2.1 与 §8.5）：

- 入口不是 7×24：没有 location 被使用时 `/webhook` 不存在。~~由对账补偿漏掉的事件~~ — 对账已于 #58 删除，漏掉的事件不再补（设计 §9.4）。
- GitHub token 与 agent 同进程。缓解：fine-grained PAT 仅授权目标仓库、无 webfetch、工具白名单、命令模式拦截。
- 评审以用户本人身份发出，只能是 `COMMENT`。

## 被否决的备选

- **独立 daemon 宿主**：在"opencode 常驻 + 单用户"前提下收益不足；保留为升级路径（需要 7×24 或多人多仓库时把 `host/` 换掉即可，`core/` 不动）。
- **在插件里复刻 `gh webhook forward` 的 WebSocket 协议**：~~连的是 GitHub 内部未公开服务，官方限定开发用途、每 repo 同时仅一人、不支持 App webhook；自己复刻等于把该风险私有化。~~ **已被 ADR 0004 修订**（M5）：上述三条代价经重新评估被接受，转发通道作为第二个入口落地，并与本 ADR 选择的监听器并存。

## 证据

- E-1：插件内 `Bun.serve` + `node:crypto` 完成 HMAC 校验，官方测试向量通过。
- E-4：端口被占时抛可捕获错误，释放后重试成功，卸载时归还端口。
- E-6：hook 与 agent transform 都按 location 隔离；首次 prompt 会触发加载。
- M0 验收：`docs/guides/m0-acceptance.md`。
