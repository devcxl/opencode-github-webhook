import type { Database } from "bun:sqlite";
import { Rpc } from "@opencode/plugin";
import { z } from "zod";
import type { Config } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { budgetDay, budgetSummary } from "../core/store/budget.ts";
import { countByStatus, countQueued, listJobs, requeueJob } from "../core/store/jobs.ts";
import type { ForwardChannel } from "./forward-channel.ts";
import { guardLocations, guardSnapshot } from "./guard-registry.ts";
import type { WorkerLoop } from "./loop.ts";
import type { Receiver } from "./receiver.ts";

const empty = z.object({});

/** `status` 方法的输出契约：控制面给操作者看的全部只读状态。 */
const statusOutput = z.object({
  plugin: z.object({
    id: z.string(),
    listening: z.boolean(),
    port: z.number().nullable(),
    paused: z.boolean(),
    dryRun: z.boolean(),
    configPath: z.string(),
    dbPath: z.string(),
  }),
  queue: z.object({
    queued: z.number(),
    byStatus: z.record(z.string(), z.number()),
  }),
  recent: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      status: z.string(),
      repo: z.string(),
      targetNumber: z.number(),
      attempts: z.number(),
      reason: z.string().nullable(),
      createdAt: z.number(),
    }),
  ),
  /** 转发通道：每个配置的仓库一份报告（ADR 0004）。 */
  channel: z.array(
    z.object({
      repo: z.string(),
      hookId: z.number().nullable(),
      state: z.enum(["disabled", "starting", "connected", "degraded", "unavailable", "stopped"]),
      received: z.number(),
      lastEvent: z.string().nullable(),
      lastEventAt: z.number().nullable(),
      lastError: z.string().nullable(),
      staleDeleted: z.number(),
    }),
  ),
  guard: z.object({
    /** 已注册 hook 的 location（每 location 一个 guard，这里为 daemon 聚合）。 */
    locations: z.array(z.string()),
    hardened: z.array(z.string()),
    missingAgents: z.array(z.string()),
    blocked: z.number(),
    blockedReasons: z.record(z.string(), z.number()),
    rejectedAsks: z.number(),
    /** 裁剪后每个 agent 实际拿到的工具：白名单据以校准的快照。 */
    kept: z.record(z.string(), z.array(z.string())),
    pruned: z.record(z.string(), z.array(z.string())),
  }),
  budget: z.object({
    day: z.string(),
    runs: z.number(),
    tokens: z.number(),
    usd: z.number(),
    byKind: z.record(z.string(), z.object({ runs: z.number(), tokens: z.number(), usd: z.number() })),
  }),
});

/** `pause`/`resume` 的输出：操作后 worker 的暂停状态。 */
const pauseOutput = z.object({ paused: z.boolean() });
/** `retry` 的输出：`status` 为 null 表示该 job 不处于可重排队的终态（failed/skipped/expired）。 */
const retryOutput = z.object({ jobId: z.string(), status: z.string().nullable() });

/** 控制面 RPC 定义（id `ghw`）：status / pause / resume / retry。 */
export const controlDefinition = Rpc.define({
  id: "ghw",
  methods: {
    status: { input: empty, output: statusOutput },
    pause: { input: empty, output: pauseOutput },
    resume: { input: empty, output: pauseOutput },
    retry: { input: z.object({ jobId: z.string().min(1) }), output: retryOutput },
  },
  events: {},
});

/**
 * 经 ctx.rpc.register 暴露的控制面（design §10）：按 POST /api/rpc/ghw/<method> 访问，
 * 走 opencode 自己的认证，所以插件不需要第二个端口或 token。
 *
 * 注册失败时返回 null：receiver 与 worker 才是关键路径，控制面不可用不能把它们拖下水。
 */
export async function registerControlPlane(options: {
  ctx: { rpc: { register: Function } };
  db: Database;
  logger: Logger;
  receiver: Receiver;
  loop: WorkerLoop;
  config: Config;
  configPath: string;
  dbPath: string;
  channel: ForwardChannel;
  now?: () => number;
}): Promise<{ dispose: () => Promise<void> } | null> {
  const { ctx, db, logger, receiver, loop, config, configPath, dbPath } = options;
  const now = options.now ?? Date.now;

  try {
    const registration = await ctx.rpc.register(controlDefinition, {
      status: async () => ({
        plugin: {
          id: "github-webhook",
          listening: receiver.listening,
          port: receiver.port,
          paused: loop.paused,
          dryRun: config.dryRun,
          configPath,
          dbPath,
        },
        queue: { queued: countQueued(db), byStatus: countByStatus(db) },
        recent: listJobs(db, { limit: 10 }).map((job) => ({
          id: job.id,
          kind: job.kind,
          status: job.status,
          repo: job.repo,
          targetNumber: job.targetNumber,
          attempts: job.attempts,
          reason: job.reason,
          createdAt: job.createdAt,
        })),
        channel: options.channel.status(),
        guard: { locations: guardLocations(), ...guardSnapshot() },
        budget: budgetSummary(db, budgetDay(now())),
      }),
      pause: async () => {
        loop.pause();
        return { paused: loop.paused };
      },
      resume: async () => {
        loop.resume();
        return { paused: loop.paused };
      },
      retry: async (input: { jobId: string }) => {
        const job = requeueJob(db, input.jobId);
        if (!job) logger.warn("retry requested for a job that cannot be requeued", { jobId: input.jobId });
        return { jobId: input.jobId, status: job?.status ?? null };
      },
    }) as { dispose: () => Promise<void> };

    logger.info("control plane registered", { rpcId: controlDefinition.id });
    return { dispose: () => registration.dispose() };
  } catch (error) {
    // receiver 与 worker 才是关键路径，控制面注册失败不该影响它们。
    logger.error("control plane registration failed; continuing without it", { error });
    return null;
  }
}
