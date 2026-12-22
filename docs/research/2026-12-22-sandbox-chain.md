# 沙箱链路原型验证：prepare/agent 双容器 + 域名白名单代理 + UDS modelProxy + 沙箱内 opencode

- 日期：2026-12-22
- 关联：Wayfinder issue #69（P0 原型）；设计基线 `docs/redesign.md` §5.5、§10
- 原型位置：`prototypes/sandbox-chain/`（非生产代码，未接入 daemon / 插件入口）
- 环境：Manjaro Linux，Docker 29.10.2（runc），Bun 1.3.13，本机 opencode v2.6.4（258MB 动态链接 ELF），`@opencode/client` 2.0.30，git 2.56.1；真实 Docker 容器验证（非本地进程替代）
- 证据分级：【已验证事实】= 本机实际运行输出；【未验证/存疑】= 推理或依赖外部环境，尚未实测

## 0. 结论

**P0 沙箱执行链路（独立浅克隆 → prepare 经域名白名单 CONNECT 代理装依赖 → 销毁 → agent `--network none` 共享克隆 + UDS modelProxy + 沙箱内临时 opencode server 被宿主 SDK 驱动完成只读会话）在真实 Docker 中通过。**

| 验证项 | 结果 | 证据 |
| --- | --- | --- |
| 真实 Docker 双容器可运行（非替代方案） | ✅ | prepare/agent 均为真实容器；prepare `--rm` 退出后 `docker container inspect` 失败，确认销毁后才启动 agent |
| 任务独立浅克隆，prepare/agent 共享 | ✅ | `--depth 1` 克隆本地裸仓库；`shallow=true`、`git dir` 在克隆目录内；agent 内 `require("is-number")` 可用，`node_modules` 与 README 可见 |
| prepare 经域名白名单 CONNECT 代理装依赖 | ✅ | 白名单仅 `registry.npmjs.org`：允许 CONNECT 返回 200、`api.github.com` CONNECT 返回 403（curl exit 56）；`npm install` 成功；代理事件记录 allowed/denied 两条目标 |
| prepare `bridge` 模式的绕过风险被实测暴露 | ⚠️ | bridge 容器忽略代理直接访问 `api.github.com` 得到 200；代理白名单只是环境变量约定，不是硬网络隔离 |
| prepare `uds` 模式（`--network none` + UDS 代理）消除绕过 | ✅ | 同一代理改监听 UDS 并挂进 prepare 容器，用镜像内转发器映射到 `127.0.0.1:18080`；`npm install` 仍成功，直连 `api.github.com` 失败（exit 6，无法解析/无路由） |
| agent 容器 `--network none` 且无外网 | ✅ | 容器内仅 `lo`，默认路由 0 条；DNS `EAI_AGAIN`，TCP 出境 `ENETUNREACH`，TCP 宿主网关 `ENETUNREACH` |
| 宿主 modelProxy 只监听任务专属 UDS 并挂载进 agent，容器内本地转发可达 | ✅ | `Bun.serve({ unix: <task>/run/model.sock })` 复用 #68 `handleModelProxyRequest`；容器内 `127.0.0.1:11434` 转发到该 socket；opencode 两次模型请求均经代理转发 |
| UDS modelProxy 流式 usage 非 0 并计价 | ✅ | 2 次 request、2 次 usage 事件；job tokens=330（input 300 / output 30），USD=0.000063，`estimated=false`；与 opencode 会话统计 `{input:300, output:30}` 一致 |
| 沙箱内临时 opencode server 可被宿主驱动完成只读会话 | ✅ | 宿主 `@opencode/client` 经反向 UDS 控制桥（自定义 UDS fetch）创建会话、prompt、轮询到 `succeeded`；模型第一轮返回 `read` 工具调用，第二轮 assistant 文本包含 fixture 标记；消息类型 `idle,assistant,assistant,user`，内容类型 `text,tool` |
| 无宿主 HOME / 密钥 / Docker socket 可见 | ✅ | 非 root uid=1000；HOME=`/tmp/home`；`/home/devcxl`、`~/.ssh`、`~/.aws`、`~/.config/gh`、`.netrc`、`/var/run/docker.sock`、`/run/docker.sock` 均不存在；`/proc/self/mountinfo` 无宿主 HOME；宿主 secret 环境变量（`GITHUB_TOKEN`、`HALF_CABBAGE_API_KEY` 等）未注入 |
| 容器加固可行 | ✅ | prepare/agent 均 `--cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp:...mode=1777 --user 1000:1000`；agent 额外 `--pids-limit 256 --memory 2g --cpus 2`；npm 与 opencode 在只读根下正常运行 |
| 退出清理 | ✅ | agent `docker rm -f` 后 inspect 失败；临时目录、UDS 文件删除；测试临时目录 root 确认不存在 |
| 不影响生产入口 | ✅ | 原型独立目录；根 `bun test` 337 pass / 0 fail（34 文件），`bun run typecheck` 无输出；对 #68 原型仅导出已有请求处理器（行为不变，原测试 8 pass） |

**P0 结论**：链路在原型级可行，所有 issue #69 列出的 P0 问题都有真实 Docker 实测证据。生产落地前需要解决的重点是：**prepare 必须用 UDS 模式（或等价网络策略）而非仅靠 bridge+代理环境变量**、**镜像/依赖准备边界与镜像体积**、**daemon 与 opencode server 的 SDK 版本对齐与就绪/等待接口**、**任务 uid/卷权限映射**、**控制桥与 socket 权限的进程/任务隔离**，详见 §6。

## 1. 原型结构

| 文件 | 作用 |
| --- | --- |
| `allowlist-proxy.ts` | 域名白名单 HTTP/HTTPS CONNECT 代理：默认拒绝，精确域名或 `*.example.com`；支持 TCP（bridge 模式）与 Unix socket（uds 模式）监听；记录事件但不解密 TLS、不持有凭据 |
| `mock-upstream.ts` | 宿主侧 OpenAI 兼容 SSE mock 上游：第一轮返回 `read` 工具调用，第二轮基于 tool 结果返回 assistant 文本，usage 固定 100/20 + 200/10 |
| `uds-fetch.ts` | 基于 Bun `fetch(..., { unix })` 的自定义 fetch，使 `@opencode/client` 走 UDS |
| `sandbox.ts` | Docker 编排：浅克隆 fixture、镜像检查/构建、prepare 容器、代理、销毁确认、agent 容器、UDS modelProxy、只读配置生成、就绪探测、隔离自检、SDK 会话驱动、结果汇总与清理 |
| `image/Dockerfile` | `FROM node:22-bookworm`，复制 opencode 二进制与三个脚本，设置 `USER node`（uid 1000） |
| `image/forwarder.mjs` | 容器内 TCP → Unix socket 双向转发（agent 的 modelProxy；prepare uds 的白名单代理） |
| `image/control-bridge.mjs` | 容器内 Unix socket → 本地 TCP 转发（把 opencode server 反向暴露给宿主） |
| `image/check.mjs` | 容器内隔离面自检，输出 JSON（uid/HOME/敏感路径/挂载/网络接口/路由/共享克隆/socket） |
| `demo.ts` | 可执行演示脚本（`GHW_PREPARE_MODE=uds` 可切 UDS prepare） |
| `sandbox-chain.test.ts` | 3 个代理单测 + 2 个真实 Docker 集成测试（bridge/uds prepare） |

## 2. 可复现步骤与实际输出

```bash
cd /home/devcxl/Projects/OpenCodePlugins/opencode-github-webhook

# 1) 原型测试（代理单测 + 2 个真实 Docker 集成测试，共 5 pass）
bun test prototypes/sandbox-chain/sandbox-chain.test.ts
# 结果：5 pass / 0 fail，81 expect() calls，11.22s，[已验证事实]

# 2) 全仓回归与类型检查（含本原型测试）
bun test
# 结果：337 pass / 0 fail，1349 expect() calls，34 files，27.41s，[已验证事实]
bun run typecheck
# 结果：tsc --noEmit 无输出，[已验证事实]

# 3) 原型单独类型检查
./node_modules/.bin/tsc --noEmit -p prototypes/sandbox-chain/tsconfig.json
# 结果：无输出，[已验证事实]

# 4) 可执行演示（默认 bridge prepare；GHW_PREPARE_MODE=uds 为 UDS prepare）
bun run prototypes/sandbox-chain/demo.ts
GHW_PREPARE_MODE=uds bun run prototypes/sandbox-chain/demo.ts
```

镜像首次构建（本机已有 `node:22-bookworm` 基础镜像，复制 258MB opencode 二进制并写层）：`docker build` 3703ms，产物 `ghw-sandbox-p0:local` 1.4GB【已验证事实】。第二次运行复用镜像 `built=false`。

### 2.1 bridge 模式演示实测输出（节选）

```text
[demo] prepareMode=bridge
[clone] base=8bc449fe0326 shallow=true independentGitDir=true ms=197
[proxy] connect host=registry.npmjs.org:443 allowed=true
[proxy] connect host=api.github.com:443 allowed=false reason=not-allowlisted
[proxy] connect host=registry.npmjs.org:443 allowed=true
[prepare] exit=0 ms=3346
[prepare] prepare_uid=1000
[prepare] prepare_docker_socket=absent
[prepare] prepare_host_home=absent
[prepare] proxy_allowed_http=200
[prepare] proxy_denied_http=000
[prepare] proxy_denied_curl_exit=56
[prepare] direct_egress_http=200
[prepare] direct_egress_curl_exit=0
[prepare] added 1 package in 1s
[prepare] prepare_is_number=true
[prepare] prepare_done=true
[prepare] removedBeforeAgent=true node_modulesVisible=true proxyAllowed=200 proxyDenied=000
[modelProxy] unix=/tmp/opencode/ghw-sandbox-chain-mLp738/run/model.sock
[agent] opencode ready over UDS ms=698 version=v2.6.4
[security] uid=1000 home=/tmp/home dnsReachable=false tcpPublic=false dockerSocketAbsent=true
[opencode] session=ses_d62bf367effe7LI7uK6HLz4GAR created
[modelProxy] request job=default protocol=openai model=mock-model stream=true
[modelProxy] usage job=default stage=openai_usage_chunk in=100 out=20 costUsd=0.00002700 allowed=true
[modelProxy] request job=default protocol=openai model=mock-model stream=true
[modelProxy] usage job=default stage=openai_usage_chunk in=200 out=10 costUsd=0.00003600 allowed=true
[opencode] outcome=succeeded ms=396 messages=idle,assistant,assistant,user assistantContent=text,tool
[opencode] assistantText=Read complete: Read file /workspace/README.md, lines 1-3 1: # Sandbox chain fixture 2: 3: sandbox-chain-fixture-69
[modelProxy] requests=2 usageEvents=2 jobTokens=330 jobUsd=0.00006300
[cleanup] agentRemoved=true
```

agent 自检摘要（演示结果 JSON）：

```json
{
  "uid": 1000,
  "home": "/tmp/home",
  "dockerSocketAbsent": true,
  "secretPathsAbsent": true,
  "hostHomeMounted": false,
  "dns": { "ok": false, "error": "EAI_AGAIN" },
  "tcpPublic": { "ok": false, "error": "ENETUNREACH" },
  "tcpHostGateway": { "ok": false, "error": "ENETUNREACH" },
  "defaultRouteCount": 0,
  "interfaces": ["lo"],
  "workspace": { "readable": true, "nodeModulesPresent": true, "isNumberWorks": true }
}
```

### 2.2 uds prepare 模式演示实测（节选）

```text
[demo] prepareMode=uds
[prepare] exit=0 ms=2650
[prepare] proxy_allowed_http=200
[prepare] proxy_denied_curl_exit=56
[prepare] direct_egress_http=000
[prepare] direct_egress_curl_exit=6
[prepare] added 1 package in 1s
[prepare] prepare_is_number=true
[prepare] prepare_done=true
[prepare] removedBeforeAgent=true node_modulesVisible=true
```

`direct_egress_curl_exit=6` 对应 `Could not resolve host: api.github.com`：`--network none` 下容器内没有 DNS/路由，只有挂载的 UDS 可用。

## 3. 启动耗时（本机实测，不含首次镜像构建）

| 阶段 | bridge 模式 | uds 模式 | 说明 |
| --- | --- | --- | --- |
| 总耗时（含自检/清理） | 8.2s | 6.1s | 含首次执行 npm 拉包；镜像已存在 |
| 浅克隆 fixture | 197ms | 123ms | 本地 file:// 裸仓库；真实远端克隆会更慢 |
| prepare 容器全流程 | 3346ms | 2650ms | 含容器启动、代理放行/拒绝验证、`npm install`（约 1–2s）、退出销毁 |
| agent 容器 `docker run -d` | 351ms | 150ms | `--network none` + 只读根 + tmpfs |
| opencode server 就绪（UDS 探测） | 698ms | 385ms | 首次请求触发项目/配置初始化；内含冷启动波动 |
| 隔离面自检 | 2243ms | 2186ms | 主要是无网 DNS 探测 1.5s 超时；实际业务可不放在关键路径 |
| 一次只读会话（prompt→succeeded） | 396ms | 154ms | mock 模型无真实推理延迟 |

真实模型推理延迟远大于以上启动开销；沙箱冷启动（prepare+agent）在秒级，可接受。

## 4. 关键实现取舍

- **prepare 代理两种传输共用同一实现**：`allowlist-proxy.ts` 监听 TCP 或 Unix socket；bridge 模式经 `host.docker.internal:<port>`，uds 模式经容器内 `forwarder.mjs` 把 `127.0.0.1:18080` 接到挂载的 `prepare-proxy.sock`。默认拒绝，只有 CONNECT 目标域名命中白名单才建立隧道；不解析 TLS 内容。
- **UDS modelProxy 复用 #68 逻辑**：仅把 `proxy.ts` 内原有 `handleRequest` 导出为 `handleModelProxyRequest`（`startModelProxy` 行为不变），#69 用 `Bun.serve({ unix })` 绑定任务专属 socket；模型 key 留在宿主上游侧（本原型 mock 不校验 key），容器内只有占位 `apiKey`。
- **反向 UDS 控制桥**：`--network none` 下宿主无法访问容器回环；容器内 `control-bridge.mjs` 监听挂载出来的 `control.sock` 并转发到 `127.0.0.1:4096`。宿主用自定义 `fetch(...,{unix})` 注入 `@opencode/client`，因此 daemon 侧仍可只用 SDK/HTTP，不需要 `docker exec` 或 `nsenter` 特权。
- **opencode 配置完全任务内生成**：`OPENCODE_CONFIG_DIR` 指向只读挂载的临时配置，`providers` 定义一个 `openai-compatible` provider，`baseURL=http://127.0.0.1:11434/v1/` 指向本地转发器；不读取宿主 `~/.config/opencode`。
- **只读根 + tmpfs**：prepare/agent 均只读根文件系统，仅 `/tmp` 为 tmpfs，`/workspace` 与 `/run/ghw` 为显式挂载；opencode 状态放 `/tmp` 下的 XDG 目录，不写宿主 HOME。

## 5. 失败模式与踩坑记录

| 现象 | 原因 | 处理/启示 |
| --- | --- | --- |
| `docker build` 报 `stat /home/devcxl/.docker/buildx/instances: permission denied` | 宿主机 `~/.docker/buildx` 被 root 所有，非 root 用户使用默认 `DOCKER_CONFIG` 失败 | 原型构建改用独立临时 `DOCKER_CONFIG` 目录（同时避免读取用户 docker 凭据）；daemon 也应使用自己的 `DOCKER_CONFIG`，不要依赖交互用户 HOME |
| opencode v2.6.4 `GET /api/server` 返回 404（带认证后） | 2.6.4 的 API 与 `@opencode/client` 2.0.30/旧文档存在差异，`/api/server` 不存在 | 就绪探测改用 `GET /api/location?location[directory]=/workspace`；不要硬编码旧接口。SDK 的 `server.info()`/`session.wait` 在 2.6.4 不可用（`wait` 打到不存在的 experimental 路径），会话完成改为轮询 `session.get({sessionID}).outcome` |
| `opencode serve --standalone` 报 `Unrecognized flag` | v2.6.4 `serve` 不接受该全局参数位置/该 flag | 直接 `opencode serve --hostname 127.0.0.1 --port 4096 --log-level warn`；用 `OPENCODE_SERVER_PASSWORD` 固定密码，API 需要 `Basic opencode:<pw>` |
| `opencode serve --hostname unix:///tmp/oc.sock` 失败（ENOTFOUND） | 只支持 TCP 主机名/IP，不支持 UDS 监听 | 用容器内反向控制桥 UDS + 宿主 UDS fetch；若生产要长期使用需稳定该控制通道并锁定 opencode/client 版本 |
| bridge prepare 中 `curl --noproxy '*' https://api.github.com` 返回 200 | Docker 默认 bridge 允许直接出网，`HTTP_PROXY/HTTPS_PROXY` 只是客户端约定，不可信代码可绕过 | 不能把 bridge+环境变量当作安全边界；生产 prepare 应使用 uds 模式（已实测可装依赖且无直连）或配合网络策略/隔离网桥限制出口 |
| 容器内运行 opencode 需要 glibc | 宿主 `/usr/bin/opencode` 是动态链接 glibc ELF（约 258MB） | 不能直接用 alpine（musl）；镜像基础需 glibc，且 opencode 二进制需预置在镜像或只读挂载 |
| 非 root 容器写入挂载克隆 | 宿主克隆属于 uid 1000，容器若用其他 uid 无权写 `/workspace` | 原型 `--user 1000:1000` 与宿主匹配；生产需按任务分配 uid 或准备卷所有权 |
| 无网 DNS 探测拖慢自检 | `dns.lookup` 在 `--network none` 下等待 1.5s 超时 | 自检脚本测得 2.2s；生产健康检查可用更短超时或只检查路由/接口 |

## 6. 镜像与依赖准备边界

- **镜像内固定部分**：glibc 基础镜像（原型 `node:22-bookworm`，本地已有）、opencode 二进制（258MB）、转发器/控制桥/自检脚本、容器内用户 uid 1000。首次构建（缓存基础镜像）3.7s，镜像 1.4GB；生产应改 `node:22-bookworm-slim`/按仓库 Dockerfile 预构建，把固定运行时压小（未在本轮验证 slim 构建，且 slim 镜像缺 `git`/`curl`，需要按工作流安装或改用 Node 脚本）。
- **prepare 产物**：`npm install`（及仓库的 `prepareCommand`）在 prepare 容器内把依赖写进共享克隆（如 `node_modules`、lockfile）；这些属于每个任务/仓库的易变层，不烘焙进公共镜像。agent 断网复用。
- **运行时依赖**：生产实现/测试可能还需要 `git`、测试工具链（node/python/go 等），应由仓库镜像或 devcontainer 预构建提供；原型 mock 的只读会话只依赖 opencode 二进制与 `/workspace` 克隆（镜像自带 node 仅用于转发器/桥/自检）。
- **允许出口域名**：原型白名单为 `registry.npmjs.org`；实际按仓库配置扩展（如 `github.com`、`codeload.github.com` 等），必须默认拒绝并明确列出。
- **不烘焙进镜像**：模型 API key、GitHub 凭据、任务克隆、任务 UDS、宿主 HOME、Docker socket。

## 7. 残余风险与后续建议

1. **prepare bridge 绕过（已实测）**：生产默认改用 uds prepare 模式，或在 Docker 之外用网络策略/命名空间只允许到代理的出口；若必须用 bridge，应接受“代理只防误用、不防恶意仓库代码”的事实。
2. **镜像体积与首次构建**：1.4GB 偏大，建议按仓库镜像瘦身并把 opencode 版本/镜像 digest 纳入 run fingerprint；opencode 二进制升级需重建镜像。
3. **控制面传输**：反向 UDS 控制桥可行，但 opencode server 本身只支持 TCP，需要容器内桥接进程；且 opencode server 密码通过容器环境变量传入，同容器内的仓库代码可读取（该层面的隔离依赖模型是“沙箱 vs 宿主”，不是“仓库代码 vs opencode”）。若要防止仓库代码直接驱动 opencode，需要进一步进程/用户隔离或把 opencode 移到独立容器/受限入口，超出本轮 P0。
4. **SDK/服务端版本漂移**：`@opencode/client` 2.0.30 与 opencode 2.6.4 在就绪探测/`session.wait` 上已出现差异；生产应锁定版本并补契约测试，或升级 `@opencode/client` 后改用流式/等待接口。
5. **任务 uid 与卷权限**：原型用固定 uid 1000 匹配宿主；生产需明确每任务 uid、克隆目录所有权、socket 目录 0700 权限与跨任务隔离；socket 目录被任务挂载为 rw，需确保只暴露该任务自己的 socket。
6. **真实模型/真实 GitHub 未测**：本轮 mock 上游只验证 OpenAI 兼容流式 usage 与工具调用链路，未验证真实 Anthropic/OpenAI 兼容 provider 的请求头/长流/超时；真实 GitHub 克隆与 prepare 依赖网络延迟未纳入；真实模型推理耗时未测。
7. **失败恢复**：原型只覆盖正常完成与启动失败日志；daemon 侧仍需处理容器启动超时、opencode 崩溃、Docker daemon 重启、孤儿容器/socket/临时目录的 reconciler 清理；`docker run --rm` prepare 在极端崩溃下可能遗留，需要按标签清理。
8. **兼容性未测**：Podman/rootless Docker/microVM 未测；`--read-only`、`--user 1000`、tmpfs 等参数在 rootless 下可能行为不同，需单独验证。
