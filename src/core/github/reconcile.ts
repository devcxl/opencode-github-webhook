import type { GitHubClient } from "./client.ts";
import { toPullRequestInfo } from "./pulls.ts";
import { issueBodyHash } from "../business-keys.ts";
import { parseRepo } from "../repo.ts";
import type { SnapshotPullRequest, SnapshotReadyIssue } from "../reconcile/plan.ts";

/**
 * 对账快照的抓取：全只读、限量，每个仓库每次对账 2–4 个 GET（design §9.4）。
 */

/** 开着的 PR，按 planner 需要的形状裁剪。一次请求。 */
export async function fetchOpenPullRequests(
  client: GitHubClient,
  repo: string,
  limit = 50,
): Promise<SnapshotPullRequest[]> {
  const { owner, name } = parseRepo(repo);
  const raw = await client.request<Record<string, any>[]>(
    "GET",
    `/repos/${owner}/${name}/pulls?state=open&per_page=${Math.min(limit, 100)}`,
  );
  return raw.map((entry) => {
    const info = toPullRequestInfo(repo, entry);
    return {
      number: info.number,
      headSha: info.headSha,
      draft: info.draft,
      fromFork: info.fromFork,
      changedFiles: info.changedFiles,
      changedLines: info.additions + info.deletions,
    };
  });
}

/** issue timeline 里我们关心的字段。 */
interface TimelineEvent {
  event?: string;
  label?: { name?: string };
  actor?: { login?: string };
}

/**
 * 带 `ready` 标签的开着的 issue，外加打标签者的 login。
 *
 * 授权看的就是"谁打的标签"（design §8.1），而对账周期没有 webhook payload 可读，只能从 issue timeline
 * 里把它捞回来。每周期只检查有界的候选数（且只查被请求的那些，从新到旧），把对账预算压在每仓库几个请求内。
 */
export async function fetchReadyIssues(
  client: GitHubClient,
  input: { repo: string; label: string; maxActorLookups?: number; limit?: number },
): Promise<SnapshotReadyIssue[]> {
  const { owner, name } = parseRepo(input.repo);
  const maxLookups = input.maxActorLookups ?? 5;
  const raw = await client.request<Record<string, any>[]>(
    "GET",
    `/repos/${owner}/${name}/issues?state=open&labels=${encodeURIComponent(input.label)}&per_page=${Math.min(input.limit ?? 50, 100)}`,
  );

  const candidates = raw.filter((entry) => entry.pull_request === undefined || entry.pull_request === null);
  const issues: SnapshotReadyIssue[] = [];
  let lookups = 0;

  for (const entry of candidates) {
    const number = Number(entry.number);
    const bodyHash = issueBodyHash(String(entry.title ?? ""), String(entry.body ?? ""));
    let labelActor: string | null = null;

    if (lookups < maxLookups) {
      lookups += 1;
      const timeline = await client.request<TimelineEvent[]>(
        "GET",
        `/repos/${owner}/${name}/issues/${number}/timeline?per_page=100`,
      );
      // 该标签最后一条 labeled 事件才是当前生效的那次（标签现在还在）。
      for (let index = timeline.length - 1; index >= 0; index -= 1) {
        const event = timeline[index]!;
        if (event.event === "labeled" && event.label?.name === input.label && event.actor?.login) {
          labelActor = event.actor.login;
          break;
        }
      }
    }

    issues.push({ number, bodyHash, labelActor });
  }

  return issues;
}
