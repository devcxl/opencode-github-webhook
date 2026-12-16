import type { StoreDatabase } from "../store/migrations.ts";
import { Rpc } from "@opencode/plugin";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { Logger } from "../log.ts";
import { budgetDay, budgetSummary } from "../store/budget.ts";
import { countByStatus, countDeliveriesByVia, countQueued, listJobs, requeueJob } from "../store/jobs.ts";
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
  /** 两条入口各自的投递量：`via` 是"其中一条还用不用"的直接证据。 */
  ingress: z.array(z.object({ via: z.string(), deliveries: z.number(), lastAt: z.number() })),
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
    missingAgents: z.array(z.string()),
    blocked: z.number(),
    blockedReasons: z.record(z.string(), z.number()),
    rejectedAsks: z.number(),
  }),
  budget: z.object({
    day: z.string(),
    runs: z.number(),
    tokens: z.number(),
    usd: z.number(),
    byKind: z.record(z.string(), z.object({ runs: z.number(), tokens: z.number(), usd: z.number() })),
  }),
  /** 存储是否可用。不可用时其余字段是空的，错误原因在这里。 */
  storage: z.object({
    available: z.boolean(),
    error: z.string().nullable(),
  }),
});

/** `pause`/`resume` 的输出：操作后 worker 的暂停状态。 */
const pauseOutput = z.object({ paused: z.boolean() });
/** `retry` 的输出：`status` 为 null 表示该 job 不处于可重排队的终态（failed/skipped/expired）。 */
const retryOutput = z.object({ jobId: z.string(), status: z.string().nullable() });

/** 控制面 RPC 定义（id `ghw`）：status / pause / resume / retry。 */
const controlDefinition = Rpc.define({
  id: "ghw",
  methods: {
    status: { input: empty, output: statusOutput },
    pause: { input: empty, output: pauseOutput },
    resume: { input: empty, output: pauseOutput },
    retry: { input: z.object({ jobId: z.string().min(1) }), output: retryOutput },
  },
  events: {},
});

/** 注册控制面处理器；失败只记日志并返回 null，关键路径不受影响。 */
async function registerControlHandlers(
  ctx: { rpc: { register: Function } },
  logger: Logger,
  handlers: {
    status(): Promise<Record<string, unknown>>;
    pause(): Promise<{ paused: boolean }>;
    resume(): Promise<{ paused: boolean }>;
    retry(input: { jobId: string }): Promise<{ jobId: string; status: string | null }>;
  },
  okMessage: string,
  okFields: Record<string, unknown>,
  failMessage: string,
): Promise<{ dispose: () => Promise<void> } | null> {
  try {
    const registration = (await ctx.rpc.register(controlDefinition, handlers)) as {
      dispose: () => Promise<void>;
    };
    logger.info(okMessage, okFields);
    return { dispose: () => registration.dispose() };
  } catch (error) {
    logger.error(failMessage, { error });
    return null;
  }
}

/**
 * 经 ctx.rpc.register 暴露的控制面（design §10）：按 POST /api/rpc/ghw/<method> 访问，
 * 走 opencode 自己的认证，所以插件不需要第二个端口或 token。
 *
 * 注册失败时返回 null：receiver 与 worker 才是关键路径，控制面不可用不能把它们拖下水。
 */
export async function registerControlPlane(options: {
  ctx: { rpc: { register: Function } };
  db: StoreDatabase;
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

  return await registerControlHandlers(
    ctx,
    logger,
    {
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
        ingress: countDeliveriesByVia(db),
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
        storage: { available: true, error: null },
      }),
      pause: async () => {
        loop.pause();
        return { paused: loop.paused };
      },
      resume: async () => {
        loop.resume();
        return { paused: loop.paused };
      },
      retry: async (input) => {
        const job = requeueJob(db, input.jobId);
        if (!job) logger.warn("控制面：请求重试的 job 不可重新排队", { jobId: input.jobId });
        return { jobId: input.jobId, status: job?.status ?? null };
      },
    },
    "控制面：已注册",
    { rpcId: controlDefinition.id },
    "控制面：注册失败，继续运行但无控制面",
  );
}

/**
 * 降级控制面：存储不可用时仍然注册，让操作者能通过 `status` 看到"为什么坏了"，
 * 而不是插件整个从 opencode 里消失——护栏还在工作，插件也还在，只是接不了事件。
 *
 * 写操作（pause / resume / retry）在这种状态下没有意义，一律报错而不是假装成功。
 */
export async function registerDegradedControlPlane(options: {
  ctx: { rpc: { register: Function } };
  logger: Logger;
  config: Config;
  configPath: string;
  dbPath: string;
  /** 存储不可用的原因（`StorageUnavailableError` 的消息）。 */
  error: string;
  now?: () => number;
}): Promise<{ dispose: () => Promise<void> } | null> {
  const { ctx, logger, config, configPath, dbPath, error } = options;
  const now = options.now ?? Date.now;

  return await registerControlHandlers(
    ctx,
    logger,
    {
      status: async () => ({
        plugin: {
          id: "github-webhook",
          listening: false,
          port: null,
          paused: false,
          dryRun: config.dryRun,
          configPath,
          dbPath,
        },
        queue: { queued: 0, byStatus: {} },
        ingress: [],
        recent: [],
        channel: [],
        guard: { locations: guardLocations(), ...guardSnapshot() },
        budget: { day: budgetDay(now()), runs: 0, tokens: 0, usd: 0, byKind: {} },
        storage: { available: false, error },
      }),
      pause: async () => {
        throw new Error(`存储不可用，无法暂停：${error}`);
      },
      resume: async () => {
        throw new Error(`存储不可用，无法恢复：${error}`);
      },
      retry: async (input) => {
        throw new Error(`存储不可用，无法重试 ${input.jobId}：${error}`);
      },
    },
    "控制面：已注册（降级模式，存储不可用）",
    { rpcId: controlDefinition.id, error },
    "控制面：降级注册失败",
  );
}
