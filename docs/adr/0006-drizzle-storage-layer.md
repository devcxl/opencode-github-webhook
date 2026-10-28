# ADR 0006：数据存储层迁到 drizzle-kit + drizzle-orm

- 状态：已采纳（issue #59，批 S1–S2 已落地）
- 日期：2026-10-28
- 相关：设计 `docs/design.md` §4；调研报告 `docs/research/2026-10-28-drizzle-storage-migration.md`；重构 issue #58

## 背景

存储层是本仓库最后一块手写基础设施：`src/store/*` 共 691 行、5 张表、24 个导出函数，
SQL 全部手写，schema 靠一个 `MIGRATIONS` 常量加两个幂等列迁移函数维持。

手写 SQL 在这个规模上并没有出过错——`test/db-migrations.test.ts` 早已把"新库 / 老库升级都不丢数据"
钉成契约。真正的问题在别处：

- **列名是字符串**：写错一个列名要到运行时才发现（SQLite 不校验列名以外的任何东西）。
- **schema 有两个真相来源**：手写 DDL 与"迁移函数"各改各的，加一个列要改两处、还要记得它幂等。
- **没有 schema 的类型**：行结构靠 `interface Job` 手写，SQL 与类型会各自漂移。

迁移到 drizzle 的动机不是"性能"或"功能"，而是**把 schema 变成单一真相来源，并让列名与行类型
在编译期就被检查**。

调研（见研究报告）确认了技术可行，但暴露出三个必须先解决的问题，本 ADR 逐条记录决策。

## 决策

### 1. 版本：`drizzle-orm@0.45.4` + `drizzle-kit@0.31.11`，不用 1.0.0-rc

- 0.45.4 是稳定线（2026-10-08 发布）；1.0.0-rc.5 发布于 2026-10-21，距决策仅 7 天，
  且 rc 周期内 SQLite 层改动密集（移除 `SQLiteSyncDialect`、RQBv2 切数组模式、新 casing API）。
- **两者的迁移目录格式不兼容**：rc 的迁移器遇到旧的 `meta/_journal.json` 会直接抛错。
  中途换版本 = 所有用户库起不来。版本必须一次定死，因此选稳定线。
- 代价已知且可控：
  - drizzle-kit 的 `pull` / `push` / `migrate` CLI 连不了 `bun:sqlite`（要 better-sqlite3 或
    @libsql/client）。日常开发只需要 `generate`（它只读 schema 文件、不碰数据库），不受影响。
  - 0.45.4 的 bun-sqlite 驱动把 `.run()` 的返回类型写成 `void`，`changes` 拿不到类型；
    受影响行数改用 `.returning()` 表达（语义等价：冲突返回 `[]`、成功返回行）。
- 若将来切到 1.0 正式版：先跑 `drizzle-kit up` 转换迁移目录，再处理 `__drizzle_migrations`
  的表结构升级（rc 的迁移表多 `name` / `applied_at` 两列）。基线行按 sha256 + 时间戳记账，
  正是为了那时能被认出来。

### 2. 老库接入：补列 → 校验 → 基线，三步且顺序固定

drizzle 的迁移器用 `__drizzle_migrations` 表记账，老库没有这张表，直接跑迁移器会撞
"表已存在"。因此老库走：

1. **补齐历史列**：`worktree` → `directory`（保留原有的幂等守卫）、补 `deliveries.via`。
   同时用老库 DDL 补齐**缺失的表与索引**（`create table if not exists` 对已有表是空操作）。
2. **校验形状**：逐表逐列比对 `src/store/schema.ts`；对不上就抛错。
   **绝不在形状不对的库上记账**——基线等于宣称"这份库已经是初始迁移的形状"，这句话必须为真。
   主键列允许 nullable：老库的 `TEXT PRIMARY KEY` 在 SQLite 里不隐含 NOT NULL，那是历史形状，不是错误。
3. **打基线**：把初始迁移记成"已应用"（sha256 + 时间戳，与 drizzle 内部算法一致），
   迁移器于是跳过它，只往前推新的迁移。

判据是"库里有没有自己的表"，不能只看某一张具体的表——测试里的升级 fixture 只有 `jobs` 一张表，
按单表判会把它误判成新库。

### 3. 存储不可用：降级启动，不让插件整个消失

存储坏掉时**不能让插件加载失败**：护栏（design §8.2）是安全能力，缺了它等于把用户的 session
裸露在模型与工具面前。所以：

- `openDatabase` 失败一律抛 `StorageUnavailableError`（并在抛出前关掉句柄）。
- 插件捕获它之后**降级启动**：护栏照常注册；接收器、worker、转发通道都不启动；
  控制面仍然注册，`status.storage` 报出原因，`pause` / `resume` / `retry` 一律报错而不是假装成功。
- 降级时控制面的其余字段给空值（`queue: {queued: 0, byStatus: {}}` 等），不省略字段——
  消费者不该区分"没有数据"和"字段不存在"。

### 4. 存储层按职责拆文件，不引入"Store 包装对象"

`src/store/` 最终是 8 个文件，每个只做一件事：`schema.ts`（schema 定义）、`migrations.ts`
（迁移器接线）、`legacy.ts`（老库兼容）、`db.ts`（开库与迁移编排）、`jobs.ts` / `budget.ts` /
`issueState.ts` / `jobEvents.ts`（各自的读写）。

调研报告里建议过"再包一层 Store 接口，把句柄彻底挡在业务层之外"。**没有采用**，理由：

- 业务层拿到的已经是 `StoreHandle`（只有 select / insert / update / delete / transaction / run
  六个方法），而表定义住在 `src/store/schema.ts` 里——业务层要用原始查询就得主动去 import
  表定义，那已经越过了存储层的边界。
- 再包一层对象会多一层间接：调用点从 `appendJobEvent(db, jobId, kind)` 变成
  `store.appendJobEvent(jobId, kind)`，可读性提升有限，却让"存储层有哪些操作"多了一处真相。
- 本仓库的规模（5 张表、24 个操作）撑不起一层抽象；真要拆成 `JobStore` / `BudgetStore` 之类，
  那是过度设计。

搬文件时逐块比对过内容（DDL、两个列迁移函数、两个事件函数与搬迁前逐字一致）。其中
`migrateJobWorktreeColumn` 的条件一度在搬迁中写反（有 `worktree` 就返回），被
`test/db-migrations.test.ts` 当场抓住——那条测试存在的意义正在于此。

## 后果

正面：

- schema 只有一个真相来源（`src/store/schema.ts`）；加列 = 改一处 + `bun run db:generate`。
- 列名与行类型在编译期被检查；`bun run db:generate` 的产物进版本库，迁移内容可读可审。
- 迁移器自带记账，重复打开幂等；不再需要"手写迁移必须幂等"这条人工约定。
- 行类型从 schema 推导（`$inferSelect`），`Job` / `IssueState` 不再手写；
  `status` / `outcome` / `via` 用 `text(..., { enum })` 收窄成联合类型（enum 只影响 TS 侧，
  SQL 仍是 `text`，所以不需要新的迁移）。
- 存储坏掉不再连带护栏一起消失。

代价与已知限制：

- 运行时多一个依赖（`drizzle-orm`，零传递依赖，解包 17 MB）。
- `src/store/legacy.ts`（老库兼容：历史 DDL、两处列修复、形状校验、基线）暂时保留：它说明
  "老库长什么样"，也是打基线的依据。等所有库都迁移到迁移器管过之后（不再有老库），它可以
  整块删掉——届时 `test/store-schema.test.ts` 退成"迁移产物与 schema 定义一致"。
  **不能假设用户已经升级过**：插件可能几个月没开过。
- 老库里的 `sync_state` 表（B2 删对账时的遗留）**不删**：删除用户数据是不可逆操作，
  而那张表已经无人读取。它就留在那里，将来若要清理需要单独决策。
- `jobs_dedupe` 的语义没有动：它是 `UNIQUE(dedupe_key, status)`，只拦**同状态**重复，
  跨状态重复靠 `findLiveJobByKey` 那条 SELECT 兜底。`src/store/jobs.ts` 里
  "局部唯一索引挡住同一个业务键的第二个存活 job"的注释与实现不符，已另行记录。

## 相关链接

- 调研报告：`docs/research/2026-10-28-drizzle-storage-migration.md`
- Issue #59（本次重构的规格与批次）
- Issue #58（整体重构简化）
