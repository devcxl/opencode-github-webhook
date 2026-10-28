// job handler 的公共契约：处理函数的入参上下文与返回结果形状。
// 循环层只认这份形状：status 落库、reason 参与重试判定，directory / branch 留作现场线索。
import type { StoreDatabase } from "../store/migrations.ts";
import type { Config } from "../config.ts";
import type { Logger } from "../log.ts";
import type { Job } from "../store/jobs.ts";

/** 一个 job 跑完后的结果。 */
export interface JobOutcome {
  /** 终态：succeeded 完成 / failed 失败 / skipped 按闸门或配置没做 / expired 超时或被预算中止。 */
  status: "succeeded" | "failed" | "skipped" | "expired";
  /** 机器可读的原因（如 `dry-run`、`daily-cap`、`session-timeout`），落库并写进 job_events。 */
  reason?: string;
  /** 兜底失败文本，落库到 jobs.error；handler 的结果一般只给 reason。 */
  error?: string;
  /** 本次运行的会话 id，便于在 opencode 里找到现场。 */
  sessionId?: string;
  /** 用过的目录（worktree 或 scratch），清理与排查用。 */
  directory?: string;
  /** 本任务创建的 branch，人工接管时用。 */
  branch?: string;
}

/** handler 运行时拿到的一切：库、配置、日志，以及循环 stop() 时会 abort 的信号。 */
export interface JobHandlerContext {
  db: StoreDatabase;
  config: Config;
  logger: Logger;
  signal: AbortSignal;
}

/** 一个 job 的处理函数：按 job.kind 注册给循环；返回终态结果，抛出的异常由循环兜底记为 failed。 */
export type JobHandler = (job: Job, context: JobHandlerContext) => Promise<JobOutcome>;
