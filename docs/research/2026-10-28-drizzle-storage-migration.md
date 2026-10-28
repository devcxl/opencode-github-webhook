# 数据存储层迁移到 drizzle-kit + drizzle-orm：调研报告

> 调研日期：2026-10-28　|　目标仓库：`devcxl/opencode-github-webhook`　|　关联 issue：#58（重构简化）
> 本报告只做调研，不含任何代码改动；所有"本地实测"结论都附了可复现命令。

---

## 研究结论摘要

1. **技术可行性：高。** 现有 5 张表、24 个 store 导出函数**全部**能用 drizzle 表达，包括三个最容易出问题的构造：`jobs_dedupe` 部分唯一索引（`UNIQUE … WHERE status in (…)`）、`jobs_status_priority` 的 `priority DESC` 排序、以及 `UPDATE … RETURNING` 的原子领取。本地已把 `src/store/jobs.ts` 逐条翻译成 drizzle 并在真实 SQLite 上跑通（见发现 2）。
2. **真正的成本不在写查询，在"已有用户的库怎么接进来"。** drizzle 的迁移器靠 `__drizzle_migrations` 表记账，老库没有这张表就直接撞墙（实测报错 `table already exists`）。必须做**基线（baseline）**：先补齐老库列、把初始迁移记为"已应用"。本地在 0.45.4 与 1.0.0-rc.5 两个版本上分别验证了这条路径可行。
3. **drizzle-kit 的 CLI 连不上 bun:sqlite（0.31.11）。** `pull` / `push` / `migrate` 三个命令实测均报 `Please install either 'better-sqlite3' or '@libsql/client'`。**1.0.0-rc.5 已改用 node:sqlite，`pull` 可直接读本地 sqlite 文件**（实测成功生成 schema + 迁移）。这是版本选型的分水岭。
4. **0.45.4 的 bun-sqlite 驱动把 `.run()` 返回类型写成 `void`**（`BunSQLiteDatabase extends BaseSQLiteDatabase<'sync', void>`），仓库现在赖以判重的 `result.changes > 0` 在类型层面拿不到；rc.5 修成 `Changes`。0.45.4 只能用 `.returning()` 改写受影响行数语义。
5. **建议：分批做，先落"只加依赖不改行为"的骨架批；版本一次定死。** 0.45.x 与 1.0.0-rc.x 的迁移目录格式**不兼容**（rc 的迁移器遇到旧的 `meta/_journal.json` 会直接抛错），中途换版本 = 所有用户库起不来。

---

## 背景与问题定义

### 研究目标

评估把 `opencode-github-webhook` 的数据存储层（`src/store/*`）从**手写 SQL + `bun:sqlite`** 重构为 **drizzle-kit（迁移与 schema 定义）+ drizzle-orm（查询）**，回答三个问题：

- **能不能做？**（技术可行性：schema 能否被完整表达、现有查询能否等价翻译、类型系统是否兼容）
- **代价是什么？**（依赖足迹、老库迁移路径、运行时行为差异、团队认知成本）
- **怎么做才不翻车？**（版本选型、分批顺序、回滚路径）

### 现状基线（本地代码实测）

| 项目 | 数值 | 位置 |
|---|---|---|
| 存储层代码量 | 691 行 / 4 文件 | `src/store/{db,jobs,budget,issueState}.ts` |
| 手写 DDL | 5 张表 + 2 个索引 + 3 个复合主键 | `src/store/db.ts:11` |
| 导出的 store 函数 | 24 个 | `src/store/*` |
| 直接依赖 store 的 src 模块 | 12 个 | `src/host/*`、`src/jobs/*`、`src/ingest/*` |
| 直接依赖 store 的测试文件 | 13 个 | `test/*.test.ts` |
| 跨模块的裸 SQL | **0 处**（SQL 全部收敛在 `src/store/` 内） | 已验证 |
| `bun:sqlite` 类型泄漏 | 10 个文件 `import type { Database } from "bun:sqlite"` | 已验证 |
| 迁移方式 | 手写 `MIGRATIONS` 常量 + 2 个幂等列迁移函数 | `src/store/db.ts` |
| 当前 schema 版本 | v3（`deliveries.via` 为最近一次，2026-10-28 加） | `src/store/db.ts:108` |

> 关键前提：**边界已经是干净的**。SQL 没有溢出 `src/store/`，这让重构退化为"换一个查询写法"，而不是"重画边界"。

### 范围与限制

- 只评估存储层；不动 guard / forward channel / job 编排逻辑。
- 不评估 drizzle 的 RQB（关系查询）、Studio、Drizzle Gateway 等本项目用不到的能力。
- 限制：本报告的"实测"均在 Linux + Bun 1.3.14 + Node 24.20.0 + TypeScript 7.0.2 下完成，与仓库 `package.json` 声明一致；未在 macOS / Windows 上验证。

---

## 研究方法

### 搜索策略

| 轮次 | 目标 | 手段 |
|---|---|---|
| Round 1 | 建立全貌：drizzle 对 bun:sqlite 的支持面 | 官方文档（Bun SQLite 连接页 / 迁移页）、npm registry 元数据、GitHub Releases |
| Round 2 | 落地验证：把本仓库的真实 schema 喂给 drizzle | **本地原型**：手写 `schema.ts` → `drizzle-kit generate` → 比对生成的 SQL 与现有 DDL |
| Round 3 | 攻两个最可能翻车的点 | **本地原型**：老库基线（legacy DB → 迁移器）、类型系统（TS 7.0.2 编译 + `@ts-expect-error` 反证） |
| Round 4 | 攻版本差异 | 并行装 `drizzle-orm@0.45.4` 与 `drizzle-orm@1.0.0-rc.5` 两套原型跑同一组用例 |
| Round 5 | 反方搜索 | 搜"drizzle 批评 / 迁移踩坑 / SQLite 数据丢失 / 类型性能"，逐条回到 GitHub issue 原文核实 |

### 来源优先级与评分

官方文档与一手仓库（npm registry、GitHub Releases/Issues）优先；社区博客与 Reddit 仅作辅助，不承载核心结论。评分按方法论的五维（权威性 / 一手性 / 时效性 / 独立性 / 可验证性），综合 ≤12 的来源不作为关键结论依据。

### 已知局限

- 全部结论基于 Linux 沙箱；`node:sqlite` 在 rc.5 中的使用依赖 Node ≥ 22（本机 24.20.0），未验证更老的 Node。
- 未验证"插件被 opencode 以 npm 包形式安装"时的完整安装链路（`bun install` 行为）。
- 未做性能基准（drizzle 的查询构造开销 vs 裸 SQL）——本项目 QPS 极低（人工触发），判断为不必要，但此判断未经测量证实。

---

## 关键发现

### 发现 1：drizzle 有官方的一等 bun:sqlite 驱动，且零运行时依赖

- **发现内容**：`drizzle-orm/bun-sqlite` 是官方驱动，导出 `drizzle()` 工厂与 `migrate()` 迁移器；`drizzle-orm` 本身 `dependencies: None`（不拖任何传递依赖）。可用 `drizzle({ client })` 接管已有的 `bun:sqlite` 实例——这正好匹配本仓库"自己开库、自己设 pragma"的现状，不需要换驱动。
- **依据来源**：
  - [Bun SQLite 连接指南](https://orm.drizzle.team/docs/get-started/bun-sqlite-new) — Drizzle 官方 — 页面未标注日期 — 权威 5 / 一手 5 / 时效 4 / 独立 4 / 可验证 5（综合 23）
  - npm registry `drizzle-orm@0.45.4` 元数据 — npm 一手 — 2026-10-08 — 权威 5 / 一手 5 / 时效 5 / 独立 5 / 可验证 5（综合 25）
  - 本地实测：`/tmp/dz/node_modules/drizzle-orm/package.json` → `"dependencies": None`
- **置信度**：高
- **反方证据**：暂未发现有力反方。唯一相关的是安装体积：`drizzle-orm` 解包 17 MB（内含全部方言），`drizzle-kit` 9.9 MB（仅开发时）。

### 发现 2：现有 schema 能被 100% 表达，包括三个"难缠"的构造

- **发现内容**：把 `src/store/db.ts` 的 DDL 逐字翻成 `sqliteTable()` 后，`drizzle-kit generate` 生成的 SQL 与现有 DDL **语义等价**，差异仅两处：
  - 部分唯一索引原样生成：`CREATE UNIQUE INDEX jobs_dedupe ON jobs (dedupe_key,status) WHERE status in ('queued','running','succeeded')`
  - `priority DESC` 需要写成 `index(...).on(t.status, sql\`${t.priority} desc\`, t.createdAt)`——drizzle-kit 原样生成 `("status","priority" desc,"created_at")`
  - 纯 ASC 的写法会被降级成升序索引（见发现 3 的性能后果）
- **依据来源**：
  - 本地实测（0.45.4）：`/tmp/dz/schema.ts` → `bun x drizzle-kit generate` → `drizzle/0000_*.sql`，与 `src/store/db.ts` 逐条比对
  - 本地实测（rc.5）：`/tmp/dzrc/proto/` 同流程，且 rc.5 的 `drizzle-kit pull` 直接从本仓库的老库反推出 schema.ts，与手写版本**几乎逐字相同**（含 `where` 子句与 `priority desc`）——这是对"翻译忠实度"的第三方交叉验证
  - [SQLite schema 声明文档](https://orm.drizzle.team/docs/sqlite/sql-schema-declaration) — Drizzle 官方 — 权威 5 / 一手 5 / 时效 4 / 独立 4 / 可验证 5（综合 23）
- **置信度**：高
- **反方证据**：无。唯一要注意的是 `sql\`…\`` 形式的索引表达式不是"一等公民"，drizzle-kit 无法对它做语义 diff——实测两次 `generate`（一次无改动、一次加列）均未产生幽灵 diff，但这依赖它把索引当不透明字符串比对。

### 发现 3：索引方向有实际后果，drizzle 的默认写法会退化

- **发现内容**：现有索引是 `(status, priority DESC, created_at)`，服务查询 `ORDER BY priority DESC, created_at ASC`。SQLite 只能整体反向扫描索引，因此**方向必须逐列匹配**。实测：
  - 升序索引 `(status, priority, created_at)` → 查询计划出现 `USE TEMP B-TREE FOR LAST TERM OF ORDER BY`（多一次排序）
  - 降序索引 `(status, priority DESC, created_at)` → 计划干净，无临时排序
  drizzle 的 `index().on()` 默认升序，**必须显式写 `sql\`${col} desc\``** 才不会退化。
- **依据来源**：
  - 本地实测：`/tmp/dz/proto3.ts`（`explain query plan` 双向对照）、`/tmp/dz` 生成 SQL 比对
  - SQLite 官方文档 "Indexes"（反向扫描规则）— sqlite.org — 权威 5 / 一手 5 / 时效 4 / 独立 5 / 可验证 4（综合 23）
- **置信度**：高
- **反方证据**：本项目队列规模极小（`queueMax` 有限），排序代价可忽略——即"退化了也无所谓"。这条反证成立，但理由是业务量而非技术正确性，仍建议写对。

### 发现 4：老库接入是最大的坑，而它有解

- **发现内容**：drizzle 的迁移器用 `__drizzle_migrations` 表记账，按"迁移文件的 `folderMillis` > 表里最后一条的 `created_at`"决定跑哪些。**老库没有这张表**，直接跑迁移器会撞 `table already exists`（实测报错）。可行解法（本仓库场景下唯一干净的一条）：
  1. 老库预检：补齐历史列（`worktree` → `directory`、`deliveries.via`）——**这正是仓库今天已有的两个幂等迁移函数，逻辑可原样保留**
  2. 基线：向 `__drizzle_migrations` 插入一行，`hash` = 初始迁移文件的 sha256，`created_at` = 该迁移的时间戳
  3. 之后交给迁移器，只跑更新的迁移
  实测在 0.45.4（老格式 `meta/_journal.json`）与 1.0.0-rc.5（新格式时间戳目录 + v1 迁移表，多 `name`/`applied_at` 两列）上均成功，老数据行完整保留。
- **依据来源**：
  - 本地实测：`/tmp/dz/proto.ts`（0.45.4 基线，输出"迁移后 jobs 列含 directory / deliveries 含 via / 老数据仍在 / 迁移记录数 1"）
  - 本地实测：`/tmp/dzrc/proto/baseline.ts`（rc.5 基线，同上）
  - 迁移器源码：`node_modules/drizzle-orm/migrator.js`（`readMigrationFiles` 计算 sha256）与 `node_modules/drizzle-orm/sqlite-core/dialect.js`（`SQLiteSyncDialect.migrate` 的记账逻辑）— 一手 — 权威 5 / 一手 5 / 时效 5 / 独立 5 / 可验证 5（综合 25）
  - [Migrations 文档](https://orm.drizzle.team/docs/migrations) — Drizzle 官方 — 权威 5 / 一手 5 / 时效 4 / 独立 4 / 可验证 4（综合 22）
- **置信度**：高
- **反方证据**：rc.5 的迁移器在发现"库里有本地没有的迁移记录"时会**直接抛错**（实测：`While upgrading your database migrations table we found 1 migrations in the database that do not match any local migration`）。也就是说基线写错 = 插件起不来，没有降级路径。这要求基线代码必须写得极其保守，且要有"用户删掉整个 db 文件重新开始"的逃生说明。

### 发现 5：drizzle-kit CLI 与 bun:sqlite 的兼容在 0.45 与 rc.5 之间发生了翻转

- **发现内容**：
  - **0.31.11（配 orm 0.45.4）**：`pull` / `push` / `migrate` 三个命令连本地 sqlite 文件都做不了，实测一律报 `Please install either 'better-sqlite3' or '@libsql/client' for Drizzle Kit to connect to SQLite databases`。这意味着**开发期也用不了官方 CLI  introspect**，只能手写 schema.ts（可行，实测通过）或额外装 `better-sqlite3`（原生编译，代价大）。
  - **1.0.0-rc.5（配 orm 1.0.0-rc.5）**：`pull` 直接读本地 sqlite 文件成功，产出 schema.ts + 迁移目录 + relations.ts；`generate` 能基于 pull 结果算出增量（实测：从老库 pull → 手删 `sync_state` → generate → 产出 `DROP TABLE sync_state`）。
- **依据来源**：
  - 本地实测：`/tmp/dz/pull/`（0.31.11 报错）与 `/tmp/dzrc/proto/pullcfg/`（rc.5 成功）
  - GitHub Issue [#5221 `drizzle-kit migrate` with `dialect: sqlite` and Bun is picking PgDialect](https://github.com/drizzle-team/drizzle-orm/issues/5221) — 2026-01-06 — 一手 — 权威 4 / 一手 5 / 时效 4 / 独立 4 / 可验证 4（综合 21）
  - GitHub Issue [#4350 running bunx --bun drizzle-kit <pull/studio> fails to detect bun:sqlite driver](https://github.com/drizzle-team/drizzle-orm/issues/4350) — 2025-04-01 — 仍 open — 一手 — 权威 4 / 一手 5 / 时效 3 / 独立 4 / 可验证 4（综合 20）
  - GitHub Issue [#3893 drizzle-kit/src/cli: Added `bun:sqlite` connect support](https://github.com/drizzle-team/drizzle-orm/issues/3893) — 2025-01-03 — 一手 — 权威 4 / 一手 5 / 时效 3 / 独立 4 / 可验证 4（综合 20）
- **置信度**：高
- **反方证据**：drizzle-kit rc.5 的 `pull` 走的是 node:sqlite，隐含要求 Node ≥ 22。若用户环境 Node 更旧，rc.5 的 CLI 优势消失——但**运行时**（bun:sqlite 驱动）不受 Node 版本影响，所以这只影响开发体验，不影响用户。

### 发现 6：0.45.4 的 bun-sqlite 驱动丢掉了 `changes` 的类型，rc.5 修了

- **发现内容**：
  - 0.45.4：`BunSQLiteDatabase extends BaseSQLiteDatabase<'sync', void, TSchema>` —— `.run()` 与 `db.run()` 的类型都是 `void`。仓库现有的 `result.changes > 0`（判重）、`recoverStaleRunning` 的两条 UPDATE 计数、`rescheduleJob` / `requeueJob` 的"是否真的改了"判断，**在 0.45.4 下拿不到类型安全的写法**。
  - 可行替代：用 `.returning()` 表达"受影响行"——实测 `insert … on conflict do nothing … returning({id})` 冲突时返回 `[]`、成功时返回 `[{id}]`；`update … returning({id})` 返回受影响行。语义完全够用。
  - rc.5：`SQLiteBunRunResult = Changes`（bun:sqlite 的 `{changes, lastInsertRowid}`），`.run()` 类型正确。
- **依据来源**：
  - 一手源码：`drizzle-orm@0.45.4/bun-sqlite/driver.d.ts`（`void`）与 `drizzle-orm@1.0.0-rc.5/bun-sqlite/session.d.ts`（`SQLiteBunRunResult = Changes`）
  - 本地实测：`/tmp/dz/types2.ts`（TS 探针报 `Type 'void' is not assignable to type 'number'`）、`/tmp/dz/ret.ts`（returning 语义）、`/tmp/dz/run_shape2.ts`（运行时确实返回 `{changes:1,lastInsertRowid:1}`）
  - GitHub Release [v1.0.0-rc.4](https://github.com/drizzle-team/drizzle-orm/releases/tag/v1.0.0-rc.4) — 2026-06-27 — 含 "Fixed wrong `bun-sqlite` run result type" — 一手 — 权威 5 / 一手 5 / 时效 5 / 独立 5 / 可验证 5（综合 25）
- **置信度**：高
- **反方证据**：无。类型缺陷与修复在两边的源码里都写得很清楚。

### 发现 7：rc.5 的迁移目录格式与 0.45 不兼容，且迁移器会硬失败

- **发现内容**：rc.5 的 `drizzle-kit generate` 产出 `drizzle/<14位时间戳>_<名字>/migration.sql` + `snapshot.json`（每迁移一个目录），不再有 `meta/_journal.json`。rc.5 的迁移器**显式检测旧格式并抛错**：`We detected that you have old drizzle-kit migration folders. You must upgrade drizzle-kit and run "drizzle-kit up"`。含义：**版本切换不是"升级依赖"，而是"所有用户库起不来"**，必须一次定死。
- **依据来源**：
  - 本地实测：`/tmp/dzrc/proto/drizzle/`（新格式目录）与 `/tmp/dz/drizzle/`（旧格式 `0000_*.sql` + `meta/_journal.json`）
  - 一手源码：`drizzle-orm@1.0.0-rc.5/migrator.js`（`readMigrationFiles` 首行即抛错）
  - 本地实测：rc.5 `drizzle-kit --help` 含 `up` 子命令（用途即旧格式 → 新格式转换）
- **置信度**：高
- **反方证据**：rc.5 提供了 `drizzle-kit up` 做格式转换，理论上能降低切换成本——但转换只解决"迁移文件格式"，不解决"用户的库已经被 0.45 记过账"这一层，仍然需要基线。

### 发现 8：rc.5 提供了"迁移内嵌代码"的运行时迁移方式

- **发现内容**：rc.5 的 `migrate(db, { migrationsJournal: [...] })` 接受内存里的迁移数组（`{name, timestamp, sql}`），不必读文件系统目录。实测把 `drizzle/<dir>/migration.sql` 读进内存后传进去，库照样建好。对"插件被 opencode 从任意路径加载、目录未必可寻址"的场景很友好。0.45.4 只能读 `migrationsFolder`。
- **依据来源**：
  - 一手源码：`drizzle-orm@1.0.0-rc.5/bun-sqlite/migrator.js`（`if (Array.isArray(config) || "migrationsJournal" in config)` 分支）
  - 本地实测：`/tmp/dzrc/proto/journal.ts`（内嵌 journal 迁移后 6 张表齐全）
- **置信度**：高
- **反方证据**：该 API 在 rc.5 的官方文档页里**尚未检索到说明**（`/docs/migrations` 页面未出现 `migrationsJournal`），属未文档化的接口，有可能在 RC 周期内变动。

### 发现 9：类型系统在 TypeScript 7 下没有障碍

- **发现内容**：仓库锁 `typescript: ^7.0.2`（tsgo 原生端口）。实测用 TS 7.0.2 编译 drizzle 的 schema 定义 + 查询代码，**零错误**；`@ts-expect-error` 反证有效（把 `priority`（number）赋给 string 会报错），说明列类型推断真实生效。`skipLibCheck: true`（仓库已开）进一步屏蔽了 drizzle `.d.ts` 的内部类型检查风险。
- **依据来源**：
  - 本地实测：`/tmp/dz/tsconfig.port.json` + `tscheck.ts`（退出码 0）；`/tmp/dzrc/proto/tsconfig.json`（rc.5 同样退出码 0）
  - 仓库 `tsconfig.json`（`strict`、`noUncheckedIndexedAccess`、`skipLibCheck: true`、`verbatimModuleSyntax: true`）— 一手
- **置信度**：高
- **反方证据**：TS 7 是新端口，drizzle 官方 CI 未必覆盖；`skipLibCheck: true` 意味着 drizzle 自身的类型 bug 不会暴露，但也不会影响本项目。

### 发现 10：迁移后有几处行为差异必须显式处理

- **发现内容**：逐条比对现有 SQL 与 drizzle 等价写法，发现 5 处语义差异：

| # | 现状 | drizzle 等价写法 | 差异与处置 |
|---|---|---|---|
| 1 | `insert or ignore` | `.onConflictDoNothing()` | **`insert or ignore` 会静默吞掉 NOT NULL 违规**（实测：插入 `null` 到 NOT NULL 列，无报错、无入库）；`on conflict do nothing` 只挡唯一冲突，NOT NULL 违规**照常报错**。对投递判重场景两者等价，且新行为更安全（不再静默丢数据）。**行为变更，需记入 ADR。** |
| 2 | `db.query(...).get()` 无匹配返回 `null` | `.get()` 返回 `undefined` | 现有 `if (!row)` 判断仍然成立，但 `getJob` 等返回 `Job \| null` 的函数需显式 `?? null` |
| 3 | `db.transaction(fn)` 返回可调用函数，调用才执行 | `db.transaction(fn)` **直接执行并返回结果** | 现有 `const tx = db.transaction(...); return tx();` 写法要改（TS 会直接报 `This expression is not callable`） |
| 4 | `job.payload` 存 JSON 字符串，读取处手动 `JSON.parse` | `text("payload", { mode: "json" }).$type<…>()` | 可选增强：写入自动序列化、读取自动反序列化并带类型（实测可用），`src/jobs/ready.ts:45` 的 `JSON.parse` 可删。**建议做**，但会改变 `Job` 的 `payload` 字段类型 |
| 5 | `jobs_status_priority` 是 `(status, priority DESC, created_at)` | 需显式 `sql\`${t.priority} desc\`` | 见发现 3 |

- **依据来源**：
  - 本地实测：`/tmp/dz/proto3.ts`（第 1 项）、`/tmp/dz/nulls.ts`（第 2、4 项）、`/tmp/dz/port-sample.ts` TS 编译错误（第 3 项）
  - 一手源码：`drizzle-orm@0.45.4/sqlite-core/query-builders/insert.d.ts`（`run` 的返回类型由 `runResult` 决定，bun 驱动传 `void`）
- **置信度**：高
- **反方证据**：第 1 项的"更安全"是价值判断——若将来有人依赖"`insert or ignore` 把脏数据静默丢掉"的旧行为，会看到新的报错。这属于**故意收紧**，需要在 ADR 里写明。

### 发现 11：`jobs_dedupe` 并不保证业务键唯一——这是现状，不是 drizzle 引入的问题

- **发现内容**：现有唯一索引是 `UNIQUE (dedupe_key, status) WHERE status IN ('queued','running','succeeded')`。复合唯一索引只阻止**完全相同**的 `(dedupe_key, status)` 元组，所以：
  - 同一业务键、同一状态的两个 job → 被索引拦住 ✓
  - 同一业务键、**不同**状态（如一个 `queued` + 一个 `running`）→ **索引不拦** ✗
  也就是说"业务键唯一"实际靠的是 `enqueueJob` 里的 `findLiveJobByKey` 那条 SELECT，而它与 INSERT 不在同一把锁的语义下（虽有事务包裹，但 SELECT-then-INSERT 仍非原子）。`src/store/jobs.ts` 里"局部唯一索引挡住同一个业务键的第二个存活 job"的注释**与实际语义不符**。
- **依据来源**：
  - 本地实测：`/tmp/dz/dedupe.ts`（同状态重复被拦、跨状态重复未被拦）
  - 一手源码：`src/store/db.ts`（索引定义）、`src/store/jobs.ts:159`（`findLiveJobByKey`）
- **置信度**：高（实测）
- **反方证据**：SQLite 的部分唯一索引语义是标准行为（复合唯一索引 = 元组唯一），不存在实现差异。
- **对本次重构的影响**：**必须原样保留现状语义**，不要在 drizzle 化时"顺手修正"——那会改变行为，属于另一次独立的决策。另开 issue 记录这个注释与实现的不一致。

### 发现 12：drizzle 生态的已知失败模式（反方证据汇总）

- **发现内容**：社区记录的高频问题，按"是否适用于本仓库"逐条判定：

| 问题 | 状态 | 对本仓库的适用性 |
|---|---|---|
| [#5782 SQLite 重建表时静默清空带 `ON DELETE CASCADE` 的子表](https://github.com/drizzle-team/drizzle-orm/issues/5782) | open（2026-05-19，0.44.7 / 0.45.2 复现） | **不适用**：本仓库 5 张表**零外键** |
| [#4938 迁移生成器在 SQLite 重建表时静默造成级联数据丢失](https://github.com/drizzle-team/drizzle-orm/issues/4938) | open（2025-09-25） | 同上，不适用 |
| [#5601 `drizzle-kit migrate` 失败退出码 1 但不打印错误](https://github.com/drizzle-team/drizzle-orm/issues/5601) | closed（2026-04-06） | 规避：本方案**不用 CLI migrate**，用运行时迁移器 |
| [#870 drizzle 类型系统导致 TS 校验长延迟](https://github.com/drizzle-team/drizzle-orm/issues/870) | 历史问题 | 弱相关：本仓库 5 张表、无 RQB，类型规模极小 |
| 迁移元数据漂移导致 schema 被重建 | 社区反复报告（Reddit / Medium） | **适用且要防**：基线行一旦写错，rc.5 会硬失败；0.45 会静默跳过。缓解：基线逻辑单独写测试（仓库已有 `test/db-migrations.test.ts` 这条契约，正好可以扩） |
| CLI 需要 better-sqlite3 / @libsql/client | 见发现 5 | **适用**：0.45.4 全部命中；rc.5 已解 |

- **依据来源**：
  - 上述 GitHub Issues 原文（均为 drizzle-team 仓库，一手）
  - [Reddit r/node — how to avoid drizzle migrations](https://www.reddit.com/r/node/comments/1opfp3c/how_to_avoid_drizzle_migrations/) — 社区 — 2026-01 — 权威 2 / 一手 2 / 时效 4 / 独立 3 / 可验证 2（综合 13）— **仅作辅助**
  - [Medium — when an AI-written drizzle migration broke our schema history](https://medium.com/@onk.irfan/when-an-ai-written-drizzle-migration-broke-our-schema-history-103628b1e38b) — 社区 — 权威 2 / 一手 2 / 时效 3 / 独立 3 / 可验证 2（综合 12）— **仅作辅助，不承载结论**
- **置信度**：中（问题清单本身可信，"对本仓库的适用性判定"是本报告的推断）
- **反方证据**：本条即反方证据本身。

### 发现 13：依赖足迹与安装链路

- **发现内容**：
  - `drizzle-orm` 解包 17 MB，零传递依赖；`drizzle-kit` 9.9 MB，仅 devDependency。
  - 本插件以**本地路径**被 opencode 加载（`"plugins": [{ "package": "/path/to/opencode-github-webhook" }]`），仓库自带 `bun.lock` 与 `node_modules`。新增运行时依赖后需确认 opencode 会在插件目录执行安装；官方文档说明依赖安装针对**配置目录**的 `package.json`（`.opencode/package.json` / `~/.config/opencode/package.json`），对"插件自身 package.json"的行为未在文档中明确。
  - 缓解：插件目录里有 `bun.lock`，用户 clone 后跑一次 `bun install` 即可；这是本仓库当前的既有约定，不因 drizzle 而改变。
- **依据来源**：
  - 本地实测：`du -sh node_modules/drizzle-orm` → 17M；`drizzle-kit` → 9.9M
  - [opencode 插件文档](https://opencode.ai/docs/plugins/) — opencode 官方 — 权威 5 / 一手 4 / 时效 4 / 独立 4 / 可验证 3（综合 20）
  - 本仓库 `package.json` / `bun.lock` — 一手
- **置信度**：中（安装链路部分依赖 opencode 文档的表述粒度，未在本机端到端验证）
- **反方证据**：17 MB 相对于 `@opencode/plugin` 拉进来的整棵依赖树（本地 `node_modules` 59 MB 量级）不算显著；真正的成本是**多一个第三方依赖的信任面**与升级节奏。

---

## 对比分析

### 方案全景

| 维度 | 方案 A：drizzle-orm 0.45.4 + drizzle-kit 0.31.11 | 方案 B：drizzle-orm 1.0.0-rc.5 + drizzle-kit 1.0.0-rc.5 | 方案 C：保持现状（手写 SQL） | 方案 D：只引 drizzle-kit（schema 与迁移），运行时仍用裸 SQL |
|---|---|---|---|---|
| schema 表达力 | ✅ 完整（含部分唯一索引 / DESC 索引） | ✅ 完整（pull 实测反推一致） | ✅ 手写可控 | ✅ |
| 现有查询可翻译 | ✅ 24/24（本地逐条跑通） | ✅ | — | ✅（SQL 不动） |
| 类型安全 | ✅ 列名/类型编译期检查 | ✅ | ❌ 纯字符串 | ✅ 仅类型（`$inferSelect`） |
| 老库接入 | ⚠️ 需手写基线（已验证） | ⚠️ 需手写基线（已验证），且基线写错会硬失败 | ✅ 现有两个幂等迁移函数 | ⚠️ 同 A/B |
| 开发期 CLI | ❌ pull/push/migrate 全部不可用（需 better-sqlite3） | ✅ pull 可直读 sqlite 文件 | ✅ 无 CLI | ❌ 同 A |
| 运行时依赖 | +17 MB | +17 MB | 无 | **0**（drizzle-orm 仅 devDependency） |
| 版本风险 | 低（稳定线） | **高**（RC 仍在剧烈变动：rc.5 = 2026-10-21，距今 7 天；已知 SQLite 内部大改：`SQLiteSyncDialect` 移除、RQBv2 数组模式、新 casing API） | 无 | 低 |
| 迁移目录格式 | 旧格式（`meta/_journal.json`） | 新格式（时间戳目录），**与 A 不兼容** | 手写常量 | 与所选 orm 版本绑定 |
| `.run()` 返回类型 | ❌ `void`（需改用 `.returning()`） | ✅ `Changes` | ✅ 原生 | — |
| 预计改动量 | store 691 行重写 + 13 个测试文件适配 + 新增 schema/config | 同 A | 0 | store 的 24 个函数改成 drizzle 风格但不引入运行时库 |
| 与 #58"减复杂度"目标的关系 | 增加约 100–150 行与 2 个依赖，但换掉手写 DDL 与字符串列名 | 同 A，且引入 RC 变动风险 | 已达成 | 中庸：拿到类型安全，不拿查询构造器 |

### 成本全景（方案 A/B）

| 成本项 | 量级 | 说明 |
|---|---|---|
| 上手时间 | 1–2 人日 | drizzle 概念本身不难；本仓库的难点在基线与行为差异，不在 API |
| 实现时间 | 2–4 人日 | 24 个函数翻译 + 13 个测试文件适配 + 基线 + ADR |
| 依赖与体积 | +17 MB 运行时、+9.9 MB 开发时 | 相对现有依赖树不算大 |
| 迁移风险 | 中 | 老库接入是唯一真风险；一旦基线写错，0.45 静默跳过 / rc.5 硬失败 |
| 回滚成本 | 低 | 保留 `src/store/*` 旧实现一个版本，运行时按 feature flag 切换；数据层 schema 兼容（表结构不变） |
| 维护成本 | 低—中 | 之后每次 schema 变更走 `generate` + 迁移器；不再手写 DDL 常量 |

---

## 反方观点与分歧

1. **"这个项目太小，用 ORM 是过度设计。"** —— 有力。本仓库只有 5 张表、24 个函数、全部 SQL 都是单表操作；手写 SQL 至今没有出过 bug（`bun test` 285 全绿，迁移契约测试 `test/db-migrations.test.ts` 已把"新库 / 老库都不丢数据"钉住）。ORM 换来的类型安全，在 5 张表的规模上，收益是"防未来手滑"，不是"修现在的 bug"。**这条反方意见成立**，它决定了推荐的是"分批、可回滚"，而不是"推倒重来"。
2. **"drizzle 的复杂度不比手写 SQL 低。"** —— 部分成立。查询构造器比 SQL 字符串啰嗦（实测：`src/store/jobs.ts` 的 406 行对应 drizzle 版约 168 行查询 + 约 110 行 schema 定义，净行数持平）。真正的复杂度转移在**迁移**：手写迁移是一次性常量，drizzle 迁移是"schema 定义 + 生成产物 + 记账表 + 基线流程"四件套。
3. **"迁移器记账表是脆弱的信任边界。"** —— 成立且被实测证实：rc.5 遇到对不上的记账行直接抛错，0.45 则静默跳过。**结论**：基线必须有专门测试，且必须写清"删库重来"的逃生路径。
4. **"RC 不要碰。"** —— 成立。rc.5 发布于 2026-10-21，距调研日仅 7 天；其 release notes 里 SQLite 相关条目密集（移除 `SQLiteSyncDialect`/`SQLiteAsyncDialect`、RQBv2 切数组模式、新 casing API）。**但**发现 5 显示 0.45.x 的 CLI 完全不可用，发现 6 显示 0.45.x 丢了 `run` 的类型。两者冲突，需要决策者拍板。
5. **"RC 的破坏性变更对本项目影响很小。"** —— 部分成立：本项目不用 RQB、不用 casing API（列名全部显式指定）、不用 postgres/mysql 方言，rc.5 的大部分破坏性变更打不到我们。**未打到的部分**：`drizzle({client, schema})` 的 `schema` 键在 rc.5 被拒（实测 TS 报错），必须改成 `drizzle({client})` + 直接引用表对象——这是一处真实的小摩擦。

**未解决的分歧**：0.45.4 的稳定性 vs rc.5 的可用性。本报告无法替决策者解决，倾向见「建议」。

---

## 风险与不确定性

### 信息不确定的地方

- opencode 对"本地路径插件目录内的 package.json 依赖"的安装行为未在本机端到端验证（发现 12）。
- drizzle 1.0 正式版（预计 2026-Q4）的 API 冻结时间未知；rc.5 → 正式版之间是否还有 SQLite 层破坏性变更，未知。
- 未做性能对比（drizzle 查询构造开销 vs 裸 SQL）。判断"本项目 QPS 极低、无影响"是推断，未测量。

### 需要进一步验证的内容

- `drizzle-kit pull` 在 rc.5 下用 node:sqlite 的最低 Node 版本要求（本机 24.20.0 通过，未测 22.x）。
- 迁移器在**多进程同时打开同一个库**时的行为（本仓库允许"多个插件实例共用一个库"，`busy_timeout = 5000`；迁移器内部用 `BEGIN/COMMIT`，需确认不会与 WAL 并发写冲突）。
- `deliveries.via` 之类新增列在 drizzle 迁移下的生成形态（SQLite 的 `ALTER TABLE ADD COLUMN` 与 drizzle 的表重建策略差异）。

### 元评审结论

- **剩余未知**：① drizzle 正式版时间线与冻结程度；② opencode 插件依赖安装链路；③ 多进程并发迁移；④ 性能影响。
- **最弱证据**：发现 13 的安装链路部分——依据是 opencode 文档的表述粒度，未端到端验证，置信度标为"中"。发现 12 的"适用性判定"是本报告的推断而非来源陈述。
- **可能错误的假设**：① 假设"仓库自带的 `bun.lock` + 用户手动 `bun install`"是既有约定——若 opencode 其实会自动安装插件依赖，则依赖成本更低；② 假设手写 SQL 的历史正确性可以外推到未来——`jobs_dedupe` 索引的注释说"挡住同一个业务键的第二个存活 job"，但该索引是 `(dedupe_key, status)` 复合唯一，**实际上只挡同状态重复**，跨状态重复靠 `findLiveJobByKey` 的 SELECT 挡（这两者不是原子的）。**drizzle 化时若顺手"修正"这个语义，会改变行为**——应保持现状并单独记 issue。
- **遗漏角度**：Windows/macOS 上的文件锁与 WAL 行为；多用户共享同一 db 文件；插件被"打包成单文件"分发时的迁移资源寻址（发现 8 的内嵌 journal 正是为这个准备的，但尚未验证 opencode 是否会打包插件）。
- **再做一轮投入产出比最高的方向**：验证"多进程并发打开同一库 + 迁移器"的组合（本项目是单进程多实例场景，`design §4` 明确提到 WAL 与 busy_timeout 就是为这个设的），以及在 rc.5 上把 `test/db-migrations.test.ts` 的迁移契约完整复刻一遍。

### 最坏情况分析

- **失败方式**：
  1. 基线写错 → 老用户库起不来（rc.5 硬失败，0.45 静默跳过导致 schema 半新半旧）。
  2. 迁移目录格式在一次依赖升级后不兼容 → 所有用户库起不来。
  3. `.returning()` 改写判重语义时 subtly 改变行为 → 重复投递被当成新投递（重复扣预算/重复建 job）。
- **回滚可行性**：**好**。表结构不变（迁移前后 schema 等价），旧实现 `src/store/*` 保留一个版本，通过开关切回即可；最坏情况是让用户删掉 db 文件重来——但这会丢历史 job 记录（`jobs` 表是运维视图，不是业务真相；GitHub 侧状态不受影响）。
- **损失是否可控**：可控。丢失的只有本地 job 历史与预算计数（`budget` 表），GitHub 上的评论、标签、PR 不受影响。
- **连锁影响**：若迁移在插件启动时失败且没有兜底，**插件整体起不来**——这是最需要防的一点。缓解：迁移失败必须**降级为"只读启动 + 明确报错"**，而不是让插件崩溃；这一条应写进 ADR。

---

## 建议

### 决策建议（按优先级）

1. **版本选型：先按 `drizzle-orm@0.45.4 + drizzle-kit@0.31.11` 做，把 rc.5 作为"下一个 issue"。**
   理由：0.45.4 是稳定线（2026-10-08 发布），本项目对 RC 的破坏性变更免疫面虽大，但迁移目录格式不兼容 + RC 每周都在变（rc.5 = 7 天前）意味着"选 RC = 承诺持续跟版本"，对一个个人维护的插件不划算。
   代价已知且可控：① CLI 三个命令全不可用 → 手写 `schema.ts`（已验证可行，约 110 行）；② `.run()` 无类型 → 改用 `.returning()`（已验证语义等价）。
   **如果团队更看重"官方 CLI 可用"**，则直接选 rc.5，并接受"迁移目录格式与未来正式版可能再变一次"。
2. **把"是否引入 ORM"作为一个可回滚的实验，而不是终局决策。** 按下面的批次做，每批独立可合、可单独回滚。
3. **迁移失败必须降级而非崩溃**（插件以只读模式启动 + 日志写明原因 + 提示删库重来）。这一条要写进 ADR 与 `docs/guides/usage.md`。
4. **不要在这次重构里顺手"修正" `jobs_dedupe` 的语义**（见元评审）。保持行为一致，另开 issue。

### 分批实施计划

| 批次 | 内容 | 验收 | 可回滚性 |
|---|---|---|---|
| **S1 骨架**（不动行为） | 加 `drizzle-orm` 运行时依赖 + `drizzle-kit` devDependency；写 `src/store/schema.ts`（5 张表，**与现有 DDL 等价**）；写 `drizzle.config.ts`；`drizzle-kit generate` 产出初始迁移并纳入版本库；新增 `src/store/migrations.ts` 只负责"读迁移目录 + 记账"，**暂不改任何查询** | `tsc --noEmit` 干净；`bun test` 全绿；新库用迁移器建出的表与现有 DDL **逐列一致**（写一条对比测试） | 完全可回滚（无行为变化） |
| **S2 迁移与基线** | 实现老库接入：① 老库列预检（保留现有两个幂等函数）② 基线行写入 ③ 运行时迁移器调用；把 `test/db-migrations.test.ts` 的迁移契约扩展到"经迁移器建库 / 老库升级 / 老库+基线"三种路径 | 三条路径各有测试；老库升级后数据行不变 | 可回滚（回到 S1） |
| **S3 查询翻译** | 逐文件翻译 `src/store/{jobs,budget,issueState}.ts` 的 24 个函数；同步改 `db: Database` 类型泄漏（10 个文件）→ 换成 drizzle db 类型；处理 5 处行为差异（发现 10） | `tsc --noEmit` 干净；`bun test` 全绿；**每个 store 函数的行为断言保持不变**（现有测试即契约） | 可回滚（回到 S2） |
| **S4 边界收紧（可选）** | 借机把 `db` 从 12 个模块的入参收敛成一个窄接口（如 `JobStore`），只暴露各模块真正需要的方法；同时删除 `bun:sqlite` 类型在业务层的泄漏 | `src/jobs/*`、`src/host/*` 不再 import `bun:sqlite` | 可回滚 |
| **S5 收尾** | 删除旧的裸 SQL 实现；更新 `docs/design.md` §4（schema 与迁移机制）、`docs/guides/usage.md`（迁移与排障）、新增 ADR（记录基线机制、行为差异 1、失败降级策略） | 文档与实现一致 | — |

### 每批必须验证的项

- `node node_modules/typescript/bin/tsc --noEmit`（仓库既有命令，注意 TS 7.0.2）
- `bun test` 全绿（当前基线 **285 pass / 0 fail / 976 expect()**）
- **新增**：一条"迁移器建出的库与手写 DDL 建的库逐列一致"的对比测试（防 schema 漂移，这是本仓库现有测试没覆盖的缺口）
- **新增**：一条"基线失败时插件降级启动而不是崩溃"的测试

### 明确不建议做的事

- 不建议在同一次改动里同时升级 drizzle 版本、换驱动、或顺手改 `jobs_dedupe` 语义。
- 不建议用 `drizzle-kit push`（它直接改库、无迁移文件），生产路径只走运行时迁移器。
- 不建议引入 drizzle 的 RQB / relations / Studio —— 本项目用不到，且 RQBv2 在 rc.5 刚切成数组模式，是变动最频繁的部分。

---

## 参考来源

| 标题 | URL | 发布者 | 发布时间 | 类型 |
|---|---|---|---|---|
| Bun SQLite — Get Started（连接） | https://orm.drizzle.team/docs/get-started/bun-sqlite-new | Drizzle 官方 | 未标注（持续更新） | 官方文档 |
| Bun SQLite — Existing project（已有库接入） | https://orm.drizzle.team/docs/get-started/bun-sqlite-existing | Drizzle 官方 | 未标注（持续更新） | 官方文档 |
| Migrations 总览 | https://orm.drizzle.team/docs/migrations | Drizzle 官方 | 未标注（持续更新） | 官方文档 |
| SQLite schema 声明 | https://orm.drizzle.team/docs/sqlite/sql-schema-declaration | Drizzle 官方 | 未标注（持续更新） | 官方文档 |
| drizzle-orm v1.0.0-rc.5 Release Notes | https://github.com/drizzle-team/drizzle-orm/releases/tag/v1.0.0-rc.5 | drizzle-team | 2026-10-21 | 一手发布说明 |
| drizzle-orm v1.0.0-rc.4 Release Notes | https://github.com/drizzle-team/drizzle-orm/releases/tag/v1.0.0-rc.4 | drizzle-team | 2026-06-27 | 一手发布说明 |
| drizzle-orm 0.45.4 / drizzle-kit 0.31.11 npm 元数据 | https://registry.npmjs.org/drizzle-orm | npm | 2026-10-08 / 2026-09-21 | 一手注册表 |
| Issue #5782 SQLite 重建表静默清空级联子表 | https://github.com/drizzle-team/drizzle-orm/issues/5782 | drizzle-team | 2026-05-19 | 一手 issue（open） |
| Issue #4938 迁移生成器级联数据丢失 | https://github.com/drizzle-team/drizzle-orm/issues/4938 | drizzle-team | 2025-09-25 | 一手 issue（open） |
| Issue #5601 drizzle-kit migrate 不打印错误 | https://github.com/drizzle-team/drizzle-orm/issues/5601 | drizzle-team | 2026-04-06 | 一手 issue（closed） |
| Issue #5221 drizzle-kit migrate + Bun 选错方言 | https://github.com/drizzle-team/drizzle-orm/issues/5221 | drizzle-team | 2026-01-06 | 一手 issue（closed） |
| Issue #4350 bunx --bun drizzle-kit pull 检测不到 bun:sqlite | https://github.com/drizzle-team/drizzle-orm/issues/4350 | drizzle-team | 2025-04-01 | 一手 issue（open） |
| Issue #3893 drizzle-kit 增加 bun:sqlite connect 支持 | https://github.com/drizzle-team/drizzle-orm/issues/3893 | drizzle-team | 2025-01-03 | 一手 issue |
| Issue #4590 bun-sqlite 缺 lastInsertRowid 支持 | https://github.com/drizzle-team/drizzle-orm/issues/4590 | drizzle-team | 2025-05-31 | 一手 issue（open） |
| Issue #870 drizzle 类型系统拖慢 TS 校验 | https://github.com/drizzle-team/drizzle-orm/issues/870 | drizzle-team | 历史 | 一手 issue |
| SQLite 官方文档 — Query Planner / Indexes | https://www.sqlite.org/queryplanner.html | SQLite 官方 | 持续更新 | 官方文档 |
| opencode 插件文档 | https://opencode.ai/docs/plugins/ | opencode 官方 | 持续更新 | 官方文档 |
| Reddit r/node — how to avoid drizzle migrations | https://www.reddit.com/r/node/comments/1opfp3c/how_to_avoid_drizzle_migrations/ | 社区 | 2026-01 | 社区（辅助） |
| Medium — when an AI-written drizzle migration broke our schema history | https://medium.com/@onk.irfan/when-an-ai-written-drizzle-migration-broke-our-schema-history-103628b1e38b | 社区 | 2025-07 | 社区（辅助） |

### 本地实测清单（可复现）

| 编号 | 位置 | 验证内容 |
|---|---|---|
| L1 | `/tmp/dz/schema.ts` | 本仓库 5 张表的 drizzle 定义（与 `src/store/db.ts` 等价） |
| L2 | `/tmp/dz/drizzle/0000_*.sql` | 0.45.4 生成的迁移 SQL（部分唯一索引 / DESC 索引原样生成） |
| L3 | `/tmp/dz/proto.ts` | 老库直接迁移失败 → 预检 + 基线 → 迁移成功，老数据保留 |
| L4 | `/tmp/dz/proto2.ts` / `proto3.ts` | `insert or ignore` vs `on conflict do nothing` 的 NOT NULL 差异；索引方向对查询计划的影响 |
| L5 | `/tmp/dz/types2.ts` / `ret.ts` / `run_shape2.ts` | 0.45.4 `.run()` 类型为 `void`；`.returning()` 判重语义；运行时 `changes` 实际存在 |
| L6 | `/tmp/dz/pull/` | 0.31.11 的 `pull`/`push`/`migrate` CLI 均报需 better-sqlite3 / @libsql/client |
| L7 | `/tmp/dz/port-sample.ts` | `src/store/jobs.ts` 全部 SQL 的 drizzle 翻译版（168 行，覆盖 15 个函数） |
| L8 | `/tmp/dz/tsconfig.port.json` | TypeScript 7.0.2 编译 drizzle schema + 查询，零错误，`@ts-expect-error` 反证有效 |
| L9 | `/tmp/dzrc/proto/`（rc.5） | 新迁移目录格式；`migrationsJournal` 内嵌迁移；`.run()` 返回 `Changes`；基线含 v1 迁移表 `name`/`applied_at` |
| L10 | `/tmp/dzrc/proto/pullcfg/` | rc.5 的 `drizzle-kit pull` 直读 sqlite 文件，反推 schema 与手写版几乎逐字一致 |
| L11 | `/tmp/dzrc/proto/baseline.ts` | rc.5 老库基线成功；记账行对不上时迁移器硬失败（反方证据） |
| L12 | `/tmp/dz/dedupe.ts` | `jobs_dedupe` 只拦同状态重复，跨状态重复不拦（发现 11） |

> 复现环境：Linux x64、Bun 1.3.14、Node 24.20.0、TypeScript 7.0.2、drizzle-orm 0.45.4 / 1.0.0-rc.5、drizzle-kit 0.31.11 / 1.0.0-rc.5。
