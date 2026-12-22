# 沙箱链路原型：prepare/agent 双容器 + 域名白名单代理 + UDS modelProxy + 沙箱内 opencode（#69）

> 非生产代码，仅用于验证 `docs/redesign.md` §5.5 / §10 中 P0 沙箱执行链路，未接入 daemon / 插件入口。

## 验证内容

- 任务独立浅克隆（`git clone --depth 1 file://...`）；prepare 与 agent 共享同一克隆目录。
- prepare 容器（非 root、只读根、cap-drop ALL、no-new-privileges）通过宿主域名白名单 HTTP/HTTPS CONNECT 代理执行 `npm install`：
  - `bridge` 模式：容器在默认 bridge，经 `host.docker.internal` 访问代理；非白名单 CONNECT 返回 403。
  - `uds` 模式：prepare 容器也是 `--network none`，经挂载 UDS + 容器内转发器访问同一白名单代理；无法绕过代理直连外网。
- prepare 退出后销毁（`--rm`），agent 容器 `--network none` 启动并共享已安装 `node_modules` 的克隆。
- 宿主 modelProxy 只监听任务专属 UDS（复用 #68 的 `handleModelProxyRequest`），agent 容器内本地 TCP `127.0.0.1:11434` 经转发器接到该 UDS；模型 API key 不进入容器。
- 容器内临时 `opencode serve` 经反向 UDS 控制桥暴露给宿主 `@opencode/client`（自定义 UDS fetch），完成一次只读 `read` 工具会话；流式 usage 实时累计非 0。
- 自检：非 root uid、HOME 在 `/tmp/home`、无宿主 `/home/devcxl`、无 `~/.ssh/~/.aws/~/.config/gh/.netrc`、无 Docker socket、无其他挂载泄漏、无默认路由、仅 `lo`、DNS/TCP/宿主网关不可达。
- 记录镜像构建、克隆、prepare、agent 启动/ready、自检、会话耗时；容器与临时目录清理确认。

## 文件

| 文件 | 作用 |
| --- | --- |
| `allowlist-proxy.ts` | 域名白名单 HTTP/HTTPS CONNECT 代理（支持 TCP 与 UDS 监听，默认拒绝） |
| `mock-upstream.ts` | 宿主侧 OpenAI 兼容 mock 上游：第一轮返回 `read` 工具调用，第二轮回显工具结果并带固定 usage |
| `uds-fetch.ts` | 用 Bun 的 `unix` fetch 选项让 `@opencode/client` 走 UDS |
| `sandbox.ts` | Docker 双容器编排、时序记录、隔离自检、UDS modelProxy/控制桥、清理与结果汇总 |
| `image/Dockerfile` | `node:22-bookworm` + opencode 二进制 + 转发器/控制桥/自检脚本 |
| `image/forwarder.mjs` | 容器内本地 TCP → Unix socket 转发器（访问宿主 modelProxy / prepare 白名单代理） |
| `image/control-bridge.mjs` | 容器内 Unix socket → 本地 opencode TCP 控制桥 |
| `image/check.mjs` | 容器内隔离面自检脚本 |
| `demo.ts` | 可执行演示脚本 |
| `sandbox-chain.test.ts` | 代理单测 + 真实 Docker 集成测试（bridge/uds 两种 prepare 模式） |
| `mock-provider.ts` | 可编排 mock provider（read/write/shell/slow，记录流是否被取消） |
| `sdk-probe.ts` | #66 行为探针：event.subscribe/心跳/断线、wait/interrupt、cost/stats、自定义 agents/permissions、provider/model 目录就绪竞态 |
| `sdk-probe-demo.ts` | #66 探针可执行演示（`GHW_PROBE_HEARTBEAT_MS=16000` 观察 15s 心跳周期） |
| `sdk-probe.test.ts` | #66 探针真实 Docker 集成测试 |

## 运行

前置：本机 Docker 可用（且已有 `node:22-bookworm` 基础镜像或可拉取）、可访问 `registry.npmjs.org`（prepare 真实执行 `npm install is-number`）、存在 `/usr/bin/opencode`（原型默认用它构建镜像，`ensureSandboxImage` 支持传 `opencodeBinary`）。

```bash
# 代理单测 + 真实 Docker 集成测试（约 12s）
bun test prototypes/sandbox-chain/sandbox-chain.test.ts

# 可执行演示（默认 bridge prepare 模式）
bun run prototypes/sandbox-chain/demo.ts

# 演示 --network none + UDS 白名单代理 prepare 模式（无直连外网旁路）
GHW_PREPARE_MODE=uds bun run prototypes/sandbox-chain/demo.ts

# #66 行为探针（真实 Docker + 本地可编排 mock provider，约 11s）
bun test prototypes/sandbox-chain/sdk-probe.test.ts
bun run prototypes/sandbox-chain/sdk-probe-demo.ts
GHW_PROBE_HEARTBEAT_MS=16000 bun run prototypes/sandbox-chain/sdk-probe-demo.ts   # 观察 15s 心跳周期

# 原型类型检查
./node_modules/.bin/tsc --noEmit -p prototypes/sandbox-chain/tsconfig.json
```

结论与实测输出见 `docs/research/2026-12-22-sandbox-chain.md`（#69）与 `docs/research/2026-12-22-opencode-sdk-probe.md`（#66）。
