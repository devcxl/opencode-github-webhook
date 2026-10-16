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
  /** The forward channel: one report per configured repository (ADR 0004). */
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
    /** Locations whose hooks are registered (one guard per location, aggregated for the daemon). */
    locations: z.array(z.string()),
    hardened: z.array(z.string()),
    missingAgents: z.array(z.string()),
    blocked: z.number(),
    blockedReasons: z.record(z.string(), z.number()),
    rejectedAsks: z.number(),
    /** What each agent is actually offered after pruning: the snapshot the whitelist is checked against. */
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

const pauseOutput = z.object({ paused: z.boolean() });
const retryOutput = z.object({ jobId: z.string(), status: z.string().nullable() });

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
 * Control plane over ctx.rpc.register (design §10): reachable as POST /api/rpc/ghw/<method>
 * through opencode's own authentication, so the plugin needs no second port or token.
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
    // The receiver and the worker are the critical path; a control-plane failure must not kill them.
    logger.error("control plane registration failed; continuing without it", { error });
    return null;
  }
}
