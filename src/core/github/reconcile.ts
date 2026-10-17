import type { GitHubClient } from "./client.ts";
import { toPullRequestInfo } from "./pulls.ts";
import { issueBodyHash } from "../business-keys.ts";
import { parseRepo } from "../repo.ts";
import type { SnapshotPullRequest, SnapshotReadyIssue } from "../reconcile/plan.ts";

/** Open pull requests, shaped for the planner. One request. */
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

interface TimelineEvent {
  event?: string;
  label?: { name?: string };
  actor?: { login?: string };
}

/**
 * Open issues carrying the `ready` label, with the login of whoever applied it.
 *
 * Who applied the label is what authorises the work (design §8.1), and a reconcile cycle has no
 * webhook payload to read it from, so it is recovered from the issue timeline. Only a bounded
 * number of candidates is inspected per cycle (requested issues only, newest first) to keep the
 * reconcile budget at a couple of requests per repository.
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
      // The last labelled event for this label is the one in force (the label is present now).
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
