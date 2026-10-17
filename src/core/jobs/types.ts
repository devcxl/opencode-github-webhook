import type { Database } from "bun:sqlite";
import type { Config } from "../config.ts";
import type { Logger } from "../log.ts";
import type { Job } from "../store/jobs.ts";

export interface JobOutcome {
  status: "succeeded" | "failed" | "skipped" | "expired";
  reason?: string;
  error?: string;
  sessionId?: string;
  directory?: string;
  branch?: string;
}

export interface JobHandlerContext {
  db: Database;
  config: Config;
  logger: Logger;
  signal: AbortSignal;
}

export type JobHandler = (job: Job, context: JobHandlerContext) => Promise<JobOutcome>;
