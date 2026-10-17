import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { GitHubClient } from "../core/github/client.ts";
import { fetchOpenPullRequests, fetchReadyIssues } from "../core/github/reconcile.ts";
import type { Logger } from "../core/log.ts";
import { planReconciliation, type ReconcileRequest, type SkippedTarget, type SnapshotReadyIssue, type SnapshotPullRequest } from "../core/reconcile/plan.ts";
import { enqueueJob, listJobKeysWithStatus, recoverStaleRunning } from "../core/store/jobs.ts";
import { upsertSyncState } from "../core/store/syncState.ts";

/** 一轮对账的结果，供调用方与测试断言。 */
export interface ReconcileReport {
  repo: string;
  queued: ReconcileRequest[];
  skipped: SkippedTarget[];
  recovered: { requeued: number; failed: number };
  /** 输给了其他实例的竞争（job 已存在）的请求。 */
  raced: string[];
}

/** 对账器：加载时、定时器到点、以及测试各驱动一次 `runOnce`。 */
export interface Reconciler {
  start(): void;
  stop(): void;
  /** 立即跑一轮；加载时、定时器与测试都用它。 */
  runOnce(): Promise<ReconcileReport[]>;
}

/**
 * 补上没人监听期间发生的事（design §9.4）。
 *
 * 插件的入口并非总在线（需要有个活跃的 location，docs/research §C4），而 GitHub 从不重投，
 * 所以一轮对账问的是"哪些未完成的活还没有 job 顶着"，而不是"错过了什么"。加载时跑一次，之后
 * 按定时器跑；dry run 只打印计划，不排队。
 */
export function createReconciler(options: {
  config: Config;
  db: Database;
  logger: Logger;
  github: GitHubClient;
  availableKinds: string[];
  isPaused?: () => boolean;
  now?: () => number;
  /** 测试接缝：快照抓取器。 */
  fetchPulls?: (repo: string) => Promise<SnapshotPullRequest[]>;
  fetchReady?: (repo: string) => Promise<SnapshotReadyIssue[]>;
}): Reconciler {
  const now = options.now ?? Date.now;
  const logger = options.logger;
  const fetchPulls = options.fetchPulls ?? ((repo: string) => fetchOpenPullRequests(options.github, repo));
  const fetchReady =
    options.fetchReady ??
    ((repo: string) => {
      const readyLabel = options.config.repos[repo]?.ready.label ?? "ready";
      return fetchReadyIssues(options.github, { repo, label: readyLabel });
    });

  let timer: ReturnType<typeof setInterval> | null = null;

  const runOnce = async (): Promise<ReconcileReport[]> => {
    const reports: ReconcileReport[] = [];
    if (options.config.reconcile.enabled === false) {
      logger.debug("对账：跳过，配置未启用");
      return reports;
    }
    if (options.isPaused?.()) {
      logger.debug("对账：跳过，worker 已暂停");
      return reports;
    }
    if (Object.keys(options.config.repos).length === 0) {
      logger.debug("对账：跳过，没有配置仓库");
      return reports;
    }

    for (const repo of Object.keys(options.config.repos)) {
      try {
        logger.debug("对账：正在抓取快照", { repo, availableKinds: options.availableKinds });
        const [pulls, readyIssues] = await Promise.all([fetchPulls(repo), fetchReady(repo)]);
        const snapshot = {
          repo,
          pulls,
          readyIssues,
          knownJobs: listJobKeysWithStatus(options.db),
          availableKinds: options.availableKinds,
        };
        const plan = planReconciliation({ snapshot, config: options.config });
        logger.debug("对账：计划已生成", {
          repo,
          openPulls: pulls.length,
          readyIssues: readyIssues.length,
          knownJobs: snapshot.knownJobs.length,
          planned: plan.requests.map((request) => `${request.kind}#${request.targetNumber} (${request.reason})`),
          skipped: plan.skipped.map((entry) => `${entry.target} (${entry.reason})`),
          dryRun: options.config.dryRun,
        });
        const raced: string[] = [];
        const queued: ReconcileRequest[] = [];

        if (options.config.dryRun && plan.requests.length > 0) {
          logger.debug("对账：dry run，跳过全部入队", {
            repo,
            planned: plan.requests.map((request) => `${request.kind}#${request.targetNumber}`),
          });
        }
        for (const request of plan.requests) {
          if (options.config.dryRun) continue;
          const { inserted } = enqueueJob(options.db, {
            id: `rec-${repo.replace("/", "__")}-${request.kind}-${request.targetNumber}-${now()}`,
            deliveryId: null,
            kind: request.kind,
            repo: request.repo,
            targetNumber: request.targetNumber,
            headSha: request.kind === "review" ? request.dedupeKey.split("@").at(-1) ?? null : null,
            dedupeKey: request.dedupeKey,
            // `sender` 是 ready handler 用来授权的对象；它来自 issue 时间线（GitHub 自己记录谁打了标签），
            // 绝不来自模型。
            payload: JSON.stringify({
              source: "reconcile",
              reason: request.reason,
              ...(request.actor ? { sender: { login: request.actor } } : {}),
            }),
            priority: request.priority,
          });
          if (inserted) queued.push(request);
          else {
            raced.push(request.dedupeKey);
            logger.debug("对账：已有同键 job，跳过入队", {
              repo,
              kind: request.kind,
              targetNumber: request.targetNumber,
              dedupeKey: request.dedupeKey,
            });
          }
        }

        // 僵尸：进程死掉后留下的 running job，要么重试，要么放弃。
        const recovered = options.config.dryRun
          ? { requeued: 0, failed: 0 }
          : recoverStaleRunning(options.db, { now: now() });
        if (recovered.requeued > 0 || recovered.failed > 0) {
          logger.debug("对账：陈旧 running job 已回收", { repo, ...recovered });
        }
        upsertSyncState(options.db, {
          repo,
          prCursor: pulls.reduce((max, pull) => Math.max(max, pull.number), 0).toString(),
          issueCursor: readyIssues.reduce((max, issue) => Math.max(max, issue.number), 0).toString(),
          reconciledAt: now(),
        });

        const report: ReconcileReport = { repo, queued, skipped: plan.skipped, recovered, raced };
        reports.push(report);

        // `planned` 是快照显示还缺什么；`queued` 是本轮实际写了什么。dry run 什么都不写，
        // 所以 `planned` 就是这份报告的全部意义。
        logger.info(options.config.dryRun ? "对账：dry run 计划" : "对账：本轮完成", {
          repo,
          openPulls: pulls.length,
          readyIssues: readyIssues.length,
          planned: plan.requests.map((request) => `${request.kind}#${request.targetNumber} (${request.reason})`),
          queued: queued.map((request) => `${request.kind}#${request.targetNumber}`),
          skipped: plan.skipped.map((entry) => `${entry.target} (${entry.reason})`),
          raced: raced.length,
          recovered,
        });
      } catch (error) {
        logger.error("对账：该仓库本轮失败", { repo, error });
      }
    }

    return reports;
  };

  return {
    start() {
      if (timer) return;
      if (options.config.reconcile.enabled === false) {
        logger.info("对账：配置未启用");
        return;
      }
      void runOnce().catch((error) => logger.error("对账：初次运行失败", { error }));
      timer = setInterval(() => {
        void runOnce().catch((error) => logger.error("对账：本轮失败", { error }));
      }, options.config.reconcile.intervalMs);
      logger.info("对账：已排定定时运行", { intervalMs: options.config.reconcile.intervalMs });
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    runOnce,
  };
}
