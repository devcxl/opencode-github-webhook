# 发布链路原型验证：patch 持久化 CAS → 清理沙箱 → publisher 干净克隆推送

- 日期：2026-12-22
- 关联：Wayfinder issue #70（P0 原型）；设计基线 `docs/redesign.md` §5.4、§5.5、§10
- 原型位置：`prototypes/patch-cas-publisher/`（非生产代码，未接入 daemon / 插件入口）
- 环境：Manjaro Linux，Bun 1.3.13，git 2.56.1，TypeScript 7.0.2（`tsc --noEmit`）
- 证据分级：【已验证事实】= 本机实际运行输出；【未验证/存疑】= 推理或依赖外部环境，尚未实测

## 0. 结论

**P0 发布链路（补丁提取 → 策略校验 → sha256 CAS → 销毁沙箱 → publisher 干净克隆应用/提交/推送）在原型级通过。**

| 验证项 | 结果 | 证据 |
| --- | --- | --- |
| 沙箱侧 `git add -A` + `git diff --binary <baseSha>` 覆盖新增/修改/删除/二进制/可执行位/非 ASCII 路径 | ✅ | 6 个变更路径全部进入补丁；`GIT binary patch`、`new file mode 100755`、`deleted file mode 100644` 均出现；远端分支内容与二进制字节逐一比对一致 |
| CAS 按 sha256 寻址、0600、原子写、去重 | ✅ | 路径为 `<casRoot>/sha256/<digest>`，`sha256(cas)==digest`，mode `0600`，目录无临时文件；同内容重复写入 `created=false` |
| 销毁沙箱后 publisher 仍可发布 | ✅ | `preparePatch` 后递归删除沙箱目录，`publishPatch` 只依赖 CAS + 远端干净克隆，成功推送 |
| daemon 生成提交、普通 push、不改 main | ✅ | 提交作者 `ghw-bot`，父提交为 baseSha，`main` 保持原 SHA；push 参数无 `--force`/`+refspec` |
| 重复执行幂等 | ✅ | 第二次发布返回 `already-published`，复用同一 commit，远端 refs 与分支提交数不变 |
| 中断恢复 | ✅ | `faultAfter=apply/commit` 时远端无分支，重试 `pushed` 且仅 1 个新提交；`faultAfter=push` 时重跑识别 `already-published`，不产生重复提交 |
| 恶意 symlink 被拒绝 | ✅ | 沙箱内 `ln -s /etc/passwd leak.txt` → `PatchRejected: symlink`，CAS 未创建；CAS 中手工投毒的 mode `120000` 补丁同样被 publisher 拒绝 |
| 路径越界/`.git`/反斜杠/受保护路径被拒绝 | ✅ | 9 类手工构造补丁（`..`、绝对路径、`.git/hooks`、symlink、submodule、rename、`---/+++` 不一致、反斜杠、受保护路径）+ 垃圾内容全部在克隆/推送前拒绝，远端无分支 |
| 受保护路径默认 fail closed、可显式放行 | ✅ | `.github/workflows/**`（新增与修改）、`.github/actions/**`、`.gitmodules`、`.gitattributes` 均 `protected-path`；仅当 `allowedProtectedPaths` 显式列出该路径时放行 |
| CAS 损坏/缺失/非法 digest | ✅ | 篡改制品内容 → `cas-corrupt`；非法 digest → `cas-invalid-digest`；不存在 → `cas-missing` |
| base 缺失或补丁无法干净应用 | ✅ | 不存在 base → `base-unavailable`；上游前进后旧上下文补丁 → `patch-apply-failed`；均无远端分支、无临时目录残留 |
| 远端同名分支分叉不覆盖 | ✅ | 预置同名不同内容分支 → `branch-conflict`，远端 refs 原样保留 |
| 恶意 global config / hooks / fsmonitor 不执行 | ✅ | 设置恶意 `HOME/.gitconfig`、`GIT_CONFIG_GLOBAL`（含 `core.fsmonitor`、`core.hooksPath`、`init.templateDir`）与 5 个 hook 脚本后发布成功，标记文件未生成 |
| 不影响现有生产入口 | ✅ | 原型独立目录；根 `bun test` 全绿；未改 `src/`、`package.json`、根 `tsconfig.json` |

**残余前提**：本轮按 issue 要求用本地 bare 仓库模拟远端，**未调用真实 GitHub**（不使用真实凭据、未创建 PR、未走 GitHub App 安装令牌与 HTTPS push、未验证 branch protection 规则）。真实远端与集成到 daemon 后的状态机/租约/artifacts 表不在本次原型范围，详见 §4。

## 1. 原型结构

| 文件 | 作用 |
| --- | --- |
| `git.ts` | 安全 git 调用封装：`-c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgsign=false`，强制 `GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_TERMINAL_PROMPT=0` |
| `policy.ts` | 补丁解析与拒绝策略（路径、mode、受保护路径、rename/copy）、应用后 `git diff --raw -z` 树校验 |
| `cas.ts` | sha256 CAS：`<casRoot>/sha256/<digest>`、0600、临时文件 + fsync + 原子 rename、读取时校验哈希 |
| `flow.ts` | `extractPatch`（沙箱侧）、`preparePatch`（校验 + 落 CAS）、`publishPatch`（干净克隆、apply、二次校验、幂等/冲突检查、提交、普通 push） |
| `patch-cas-publisher.test.ts` | 23 个集成测试（真实 git 子进程 + 本地 bare 远端） |
| `demo.ts` | 可执行演示脚本 |

## 2. 可复现步骤与实际输出

```bash
cd /home/devcxl/Projects/OpenCodePlugins/opencode-github-webhook

# 1) 原型集成测试（真实 git 子进程 + 本地 bare 仓库，不依赖 GitHub 凭据）
bun test prototypes/patch-cas-publisher/patch-cas-publisher.test.ts
# 结果：23 pass / 0 fail，165 expect() calls，[已验证事实]

# 2) 全仓回归与类型检查
bun test
# 结果：332 pass / 0 fail，1268 expect() calls，33 files（包含本原型测试），[已验证事实]
bun run typecheck
# 结果：tsc --noEmit 无输出，[已验证事实]

# 3) 原型单独类型检查
./node_modules/.bin/tsc --noEmit -p prototypes/patch-cas-publisher/tsconfig.json
# 结果：无输出，[已验证事实]

# 4) 可执行演示
bun run prototypes/patch-cas-publisher/demo.ts
```

演示脚本实测输出：

```text
== 1. 沙箱提取 → CAS → 销毁沙箱 → publisher 推送 ==
[prepare] digest=4ccd9a7e85bd202246da864eb5356a160b46077be43e66b800fd58cac20f8705
[prepare] sha256(cas)=4ccd9a7e85bd202246da864eb5356a160b46077be43e66b800fd58cac20f8705 match=true
[prepare] casPath=/tmp/opencode/ghw-demo-pltQ7X/cas/sha256/4ccd9a7e85bd202246da864eb5356a160b46077be43e66b800fd58cac20f8705 size=637 files=src/a.ts,src/new.ts,src/old.txt
[prepare] casDirEntries=4ccd9a7e85bd202246da864eb5356a160b46077be43e66b800fd58cac20f8705
[sandbox] destroyed exists=false
[publisher] cas verified digest=4ccd9a7e85bd202246da864eb5356a160b46077be43e66b800fd58cac20f8705 bytes=637 files=3
[publisher] clone ready base=7e8646233616
[publisher] applied entries=3 tree=5733a9e79fdf
[publisher] committed commit=680edae8d054
[publisher] pushed branch=ghw/issue-70-demo commit=680edae8d054
[publisher] result={"status":"pushed","branch":"ghw/issue-70-demo","commit":"680edae8d054b7d51ab8ddefd63a36e99cd5078c","digest":"4ccd9a7e85bd202246da864eb5356a160b46077be43e66b800fd58cac20f8705"}
[remote] main=7e8646233616 branch=680edae8d054
[remote] new.ts="export const added = true;\n"
[remote] old.txtExists=false

== 2. 重复执行（幂等） ==
[publisher] cas verified digest=4ccd9a7e85bd202246da864eb5356a160b46077be43e66b800fd58cac20f8705 bytes=637 files=3
[publisher] clone ready base=7e8646233616
[publisher] applied entries=3 tree=5733a9e79fdf
[publisher] already-published branch=ghw/issue-70-demo commit=680edae8d054
[publisher] replay={"status":"already-published","branch":"ghw/issue-70-demo","commit":"680edae8d054b7d51ab8ddefd63a36e99cd5078c","digest":"4ccd9a7e85bd202246da864eb5356a160b46077be43e66b800fd58cac20f8705"} sameCommit=true

== 3. push 成功后崩溃（faultAfter=push）→ 重跑识别已发布 ==
[crash] caught=FaultInjected stage=push
[crash] remoteBranchExists=true
[crash] recovery=already-published commit=24fb70f9298f

== 4. 沙箱侧恶意改动被拒绝（不写入 CAS） ==
[reject] symlink: reason=symlink msg=patch mode: mode 120000 is not allowed for leak.txt
[reject] protected workflow: reason=protected-path msg=patch: protected path .github/workflows/release.yml

== 5. CAS 中被投毒的 symlink 补丁被 publisher 拒绝 ==
[reject] crafted symlink: reason=symlink
[remote] heads=ghw/issue-70-crash,ghw/issue-70-demo,main
[cleanup] workRootEntries=0
```

测试还覆盖了演示脚本未展示的：
- 二进制补丁往返（0–255 单字节序列写入 `assets/blob.bin`，远端 `git show` 字节完全一致）；
- 可执行位保留（`scripts/run.sh` 在远端树中为 `100755`）；
- 非 ASCII 路径（`docs/café.md`，补丁中为 git C 引号 + 八进制转义，解析器正确还原）；
- 删除文件生效（远端分支不存在 `src/b.txt`）；
- 受保护路径 5 种形态（新增/修改 workflow、action、`.gitmodules`、`.gitattributes`）全部拒绝，且显式例外放行时通过；
- 9 类投毒补丁的具体 reason 断言与「远端无分支、工作目录无残留」断言；
- 恶意 `core.fsmonitor` / `core.hooksPath` / `init.templateDir` 配置存在但未被执行（标记文件不存在）。

## 3. 关键实现取舍

- **双层校验**：`preparePatch` 写入 CAS 前用自研解析器校验补丁文本（路径、mode、受保护路径）；publisher 应用后再用 git 自己生成的 `--raw -z` 树元数据校验一次，并比对路径集合与 mode。即使解析器被绕过，应用后的树仍会 fail closed。
- **拒绝而非修复**：rename/copy、submodule、symlink、type change 一律拒绝；提取端显式 `--no-renames`，避免 agent 改名被静默当成 rename。对受保护路径默认拒绝，例外只能来自配置 `allowedProtectedPaths`。
- **幂等键是「远端分支树」**：publisher 先 `git apply --index` 得到期望 tree，再检查远端同名分支；树一致则 `already-published`，不一致则 `branch-conflict`。不依赖提交时间戳或 daemon 本地状态，所以 push 成功后崩溃也能安全重跑。
- **绝不 force**：push 固定 `HEAD:refs/heads/<branch>`，无 `--force`/`+`。分支名由代码生成并通过白名单正则（必须 `ghw/` 前缀、禁 `..`/空格/`.lock`/`@{`）。
- **git 安全基线集中在 `git.ts`**：所有 git 调用（含克隆、checkout、apply、commit、push）统一禁用 hooks/fsmonitor、隔离全局配置；克隆使用 `--template=` 避免模板 hooks。
- **CAS 原子写**：临时文件（同目录、`wx`、0600）→ `fsync` → `rename` → 目录 `fsync`；读取时重新计算 sha256。校验失败发生在写 CAS 之前，不会留下未通过策略的制品。

## 4. 残余风险与未覆盖项【未验证/存疑】

1. **真实 GitHub 远端未验证**：本轮只推本地 bare 仓库。GitHub App 安装令牌注入、HTTPS/SSH 认证、branch protection、PR 创建、push 后 API 对账需在有真实凭据时补测。
2. **与 daemon 状态机的集成未实现**：没有 SQLite `publication_intents` / `artifacts` 表、租约与 fencing token、前后序 intent 串行、失败分类重试、CAS 引用计数与 TTL/GC。原型只提供可复用的纯函数边界。
3. **沙箱提取端本身不可信**：`git add -A` / `git diff` 在沙箱内执行，沙箱可篡改 git、.git/config 或环境。当前防线是 daemon 侧对补丁与最终树做独立校验，且 `baseSha` 由调用方传入；但提取结果只覆盖「相对 base 的 diff」，若沙箱内 git 被替换，可能产出格式怪异但通过解析的补丁——后续应尽量用固定/只读 git 二进制，或由 daemon 对沙箱输出做更严格 schema 化。补丁大小上限、提取超时、拒绝服务（超大二进制）尚未加。
4. **补丁能力主动收窄**：rename/copy 被拒绝后，agent 改文件名会表现为「删除旧文件 + 新增新文件」（`--no-renames` 下可正常发布），但若上游补丁含 rename 元数据（例如人工构造）会被拒绝。是否需要支持 rename 需要产品决策。
5. **并发与竞态**：`ls-remote` 与 `push` 之间的并发由普通 push 的非快进失败兜底，但失败后上层需要把它映射为冲突/重试；同一分支的「多轮修订更新」不在原型内（幂等语义假设一个分支只对应一次发布）。
6. **路径编码边界**：非 ASCII 文件名的 C 引号/八进制解析已测（UTF-8）；任意非法 UTF-8 字节文件名会按 UTF-8 有损解码做策略检查（ASCII 危险串如 `..`、`/`、`.git`、受保护路径仍可识别，但未做专项模糊测试）。Windows/macOS 大小写不敏感文件系统只做了保守小写匹配，未实测。
7. **git 安全参数覆盖面**：已验证恶意 global config/hooks/fsmonitor/template 不执行；未穷尽测试仓库内 `.gitattributes` filter、`textconv`、`core.symlinks=false` 平台差异等边界。受保护路径已阻止补丁改写 `.gitattributes`，且干净克隆不继承远端仓库本地 config。
8. **CAS 损坏处理**：原型发现目标损坏时直接原子覆盖为同 digest 正确内容；生产实现应记录告警/审计，并明确「同 digest 内容必然相同」之外的保护（如只读挂载/配额）。
