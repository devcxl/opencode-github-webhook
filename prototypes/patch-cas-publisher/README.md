# 发布链路原型：patch 持久化 CAS → 清理沙箱 → publisher 干净克隆推送（#70）

> 非生产代码，仅用于验证 `docs/redesign.md` §5.4 / §5.5 / §10 中「变更制品必须持久化再清理沙箱、publisher 在 daemon 侧干净克隆发布」的链路，未接入 daemon / 插件入口。

## 验证内容

- 沙箱侧 `git add -A` + `git diff --binary <baseSha>` 提取补丁（含新增、删除、二进制、可执行位、非 ASCII 路径）。
- 补丁写入按 sha256 寻址的 CAS（`<casRoot>/sha256/<digest>`，0600，临时文件 + fsync + 原子 rename）。
- 校验路径越界（`..` / 绝对路径 / `.git` / 反斜杠）、symlink（mode `120000`）、submodule（`160000`）、rename/copy、受保护路径（默认拒绝 `.github/workflows/**`、`.github/actions/**`、`.gitmodules`、`.gitattributes`，可显式列例外）。
- 销毁沙箱后，publisher 从 CAS 取补丁，在 daemon 侧干净克隆里 `git apply --index` → 用 git 自己生成的树再校验一遍 → 由 daemon 生成提交 → 普通 `git push`（无 force）；本地 bare 仓库模拟远端。
- 所有 daemon 侧 git 调用统一带 `-c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgsign=false`，并覆盖 `GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`、空 clone template。
- 场景覆盖：重复执行幂等、apply/commit 后中断重试、push 后中断重跑识别、CAS 篡改/缺失、补丁无法应用、远端同名分支分叉拒绝、恶意 global config/hooks/fsmonitor 不执行。

## 文件

| 文件 | 作用 |
| --- | --- |
| `git.ts` | 安全 git 调用封装（固定禁用 hooks/fsmonitor、隔离用户配置） |
| `policy.ts` | 补丁解析与拒绝策略（路径、mode、受保护路径）、应用后树校验 |
| `cas.ts` | sha256 内容寻址存储（原子写、读时校验、0600） |
| `flow.ts` | `extractPatch` / `preparePatch` / `publishPatch` |
| `patch-cas-publisher.test.ts` | 集成测试（真实 git + 本地 bare 远端） |
| `demo.ts` | 可执行演示脚本 |

## 运行

```bash
# 集成测试（真实 git 子进程 + 本地 bare 仓库）
bun test prototypes/patch-cas-publisher/patch-cas-publisher.test.ts

# 可执行演示
bun run prototypes/patch-cas-publisher/demo.ts

# 原型类型检查
./node_modules/.bin/tsc --noEmit -p prototypes/patch-cas-publisher/tsconfig.json
```

结论与实测输出见 `docs/research/2026-12-22-patch-cas-publisher.md`。
