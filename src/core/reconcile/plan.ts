import { readyKey, reviewKey } from "../business-keys.ts";
import type { Config } from "../config.ts";
import { KIND_PRIORITY } from "../store/jobs.ts";

/** 对账快照眼里的一个开着 PR。 */
export interface SnapshotPullRequest {
  number: number;
  headSha: string;
  draft: boolean;
  fromFork: boolean;
  changedFiles: number;
  changedLines: number;
}

/** 一个带 `ready` 标签的开着 issue，外加是谁打的标签。 */
export interface SnapshotReadyIssue {
  number: number;
  bodyHash: string;
  /** 打标签者的 login；timeline 没说时为 null。 */
  labelActor: string | null;
}

export interface ReconcileSnapshot {
  repo: string;
  pulls: SnapshotPullRequest[];
  readyIssues: SnapshotReadyIssue[];
  /**
   * 每个已有 job 的 dedupe key 及其状态。
   *
   * 刻意收录**所有**状态，而不只是 queued/running/succeeded：如果一个 key 的 job 刚刚失败，
   * 对账还给它建新 job，就等于每个周期都重试一件注定失败的活——一个无人监管的花钱回环。
   * 终态失败改由操作者手动重来（RPC `retry`，或改动 issue 正文让内容 hash 变化）。
   */
  knownJobs: { dedupeKey: string; status: string }[];
  /** 本进程真能执行的任务种类；不在其中的一律不许入队。 */
  availableKinds: string[];
}

export interface ReconcileRequest {
  kind: "review" | "ready";
  repo: string;
  targetNumber: number;
  dedupeKey: string;
  priority: number;
  reason: string;
  /**
   * 谁授权了这件工作（当种类需要时）。ready 作业由标签授权，handler 会再复核该 login 的权限——
   * 拿不到就按 `no-actor` 跳过，这正是对账点名不出打标签者时的样子。
   */
  actor?: string;
}

/** 被跳过的目标及其理由（理由会落库，用来解释"为什么没反应"）。 */
export interface SkippedTarget {
  target: string;
  reason: string;
}

/** 一次对账的产物：该入队的请求 + 每条跳过理由。 */
export interface ReconcilePlan {
  requests: ReconcileRequest[];
  skipped: SkippedTarget[];
}

/**
 * 判断无人看守期间漏掉了什么（design §9.4）。
 *
 * 刻意做成纯函数：调用方取快照、再执行计划，于是"什么算漏掉的活"全部规则都能脱离网络、数据库与模型来测。
 *
 * 有两条规则容易写错，也正是这个函数的要点：
 * - 已存在 job 的业务键（无论 queued、running 还是 succeeded）绝不重复入队——dedupe key 就是工作的业务身份
 *   （`review:{repo}#{n}@{head}`、`ready:{repo}#{n}@{hash}`）；
 * - 只入队本进程能跑的种类，否则对账会往队列里灌一批马上被当作 "no handler" 跳过的活。
 */
export function planReconciliation(input: { snapshot: ReconcileSnapshot; config: Config }): ReconcilePlan {
  const { snapshot, config } = input;
  const requests: ReconcileRequest[] = [];
  const skipped: SkippedTarget[] = [];
  const handled = new Map(snapshot.knownJobs.map((job) => [job.dedupeKey, job.status]));
  const canRun = (kind: string) => snapshot.availableKinds.includes(kind);

  const repoConfig = config.repos[snapshot.repo];
  if (!repoConfig) return { requests, skipped: [{ target: snapshot.repo, reason: "repo-not-configured" }] };

  if (repoConfig.review.enabled && canRun("review")) {
    for (const pull of snapshot.pulls) {
      const target = `${snapshot.repo}#${pull.number}`;
      const dedupeKey = reviewKey(snapshot.repo, pull.number, pull.headSha);

      if (pull.draft) skipped.push({ target, reason: "draft" });
      else if (pull.fromFork && !repoConfig.allowForks) skipped.push({ target, reason: "fork-not-allowed" });
      else if (pull.changedFiles > repoConfig.review.maxChangedFiles) {
        skipped.push({ target, reason: `too-many-files:${pull.changedFiles}` });
      } else if (pull.changedLines > repoConfig.review.maxDiffLines) {
        skipped.push({ target, reason: `diff-too-large:${pull.changedLines}` });
      } else if (handled.has(dedupeKey)) skipped.push({ target, reason: `job-${handled.get(dedupeKey)}` });
      else {
        requests.push({
          kind: "review",
          repo: snapshot.repo,
          targetNumber: pull.number,
          dedupeKey,
          priority: KIND_PRIORITY.review ?? 20,
          reason: `unreviewed-head:${pull.headSha.slice(0, 7)}`,
        });
      }
    }
  }

  if (canRun("ready")) {
    for (const issue of snapshot.readyIssues) {
      const target = `${snapshot.repo}#${issue.number}`;
      const dedupeKey = readyKey(snapshot.repo, issue.number, issue.bodyHash);

      if (!issue.labelActor) skipped.push({ target, reason: "no-label-actor" });
      else if (handled.has(dedupeKey)) skipped.push({ target, reason: `job-${handled.get(dedupeKey)}` });
      else {
        requests.push({
          kind: "ready",
          repo: snapshot.repo,
          targetNumber: issue.number,
          dedupeKey,
          priority: KIND_PRIORITY.ready ?? 30,
          reason: `ready-label-by:${issue.labelActor}`,
          actor: issue.labelActor,
        });
      }
    }
  }

  return { requests, skipped };
}
