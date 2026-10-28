import { defineConfig } from "drizzle-kit";

/**
 * drizzle-kit 的配置：schema 的真相来源是 `src/store/schema.ts`，迁移产物落在 `drizzle/`。
 *
 * 这里不写 `dbCredentials`：本项目用的是 `bun:sqlite`，而 drizzle-kit 的 CLI（0.31.x）
 * 连 sqlite 文件需要 better-sqlite3 或 @libsql/client。我们不需要 CLI 连库——
 * 迁移由运行时执行（见 `src/store/migrations.ts`），开发期只需要 `generate`，
 * 而 `generate` 只读 schema 文件、不碰数据库。
 */
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/store/schema.ts",
  out: "./drizzle",
});
