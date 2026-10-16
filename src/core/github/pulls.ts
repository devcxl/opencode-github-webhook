import type { GitHubClient } from "./client.ts";

export function parseRepo(fullName: string): { owner: string; name: string } {
  const [owner, name] = fullName.split("/");
  if (!owner || !name) throw new Error(`invalid repository name: ${fullName}`);
  return { owner, name };
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  draft: boolean;
  state: string;
  htmlUrl: string;
  authorLogin: string;
  authorAssociation: string;
  headSha: string;
  headRef: string;
  headRepoFullName: string | null;
  baseSha: string;
  baseRef: string;
  changedFiles: number;
  additions: number;
  deletions: number;
  fromFork: boolean;
}

export function toPullRequestInfo(repo: string, raw: Record<string, any>): PullRequestInfo {
  const headRepoFullName = raw.head?.repo?.full_name ?? null;
  return {
    number: raw.number,
    title: String(raw.title ?? ""),
    body: String(raw.body ?? ""),
    draft: raw.draft === true,
    state: String(raw.state ?? "open"),
    htmlUrl: String(raw.html_url ?? ""),
    authorLogin: String(raw.user?.login ?? "unknown"),
    authorAssociation: String(raw.author_association ?? "NONE"),
    headSha: String(raw.head?.sha ?? ""),
    headRef: String(raw.head?.ref ?? ""),
    headRepoFullName,
    baseSha: String(raw.base?.sha ?? ""),
    baseRef: String(raw.base?.ref ?? ""),
    changedFiles: Number(raw.changed_files ?? 0),
    additions: Number(raw.additions ?? 0),
    deletions: Number(raw.deletions ?? 0),
    fromFork: headRepoFullName !== repo,
  };
}

export async function getPullRequest(client: GitHubClient, repo: string, number: number): Promise<PullRequestInfo> {
  const { owner, name } = parseRepo(repo);
  const raw = await client.request<Record<string, any>>("GET", `/repos/${owner}/${name}/pulls/${number}`);
  return toPullRequestInfo(repo, raw);
}

export interface PullFile {
  filename: string;
  status: string;
  patch: string | null;
  additions: number;
  deletions: number;
}

export async function listPullRequestFiles(
  client: GitHubClient,
  repo: string,
  number: number,
  limit = 100,
): Promise<PullFile[]> {
  const { owner, name } = parseRepo(repo);
  const raw = await client.request<Record<string, any>[]>(
    "GET",
    `/repos/${owner}/${name}/pulls/${number}/files?per_page=${Math.min(limit, 100)}`,
  );
  return raw.map((file) => ({
    filename: String(file.filename),
    status: String(file.status ?? "modified"),
    patch: typeof file.patch === "string" ? file.patch : null,
    additions: Number(file.additions ?? 0),
    deletions: Number(file.deletions ?? 0),
  }));
}

export interface ReviewSummary {
  id: number;
  state: string;
  body: string | null;
  login: string | null;
  commitId: string | null;
}

export async function listReviews(client: GitHubClient, repo: string, number: number): Promise<ReviewSummary[]> {
  const { owner, name } = parseRepo(repo);
  const raw = await client.request<Record<string, any>[]>(
    "GET",
    `/repos/${owner}/${name}/pulls/${number}/reviews?per_page=100`,
  );
  return raw.map((review) => ({
    id: Number(review.id),
    state: String(review.state ?? ""),
    body: typeof review.body === "string" ? review.body : null,
    login: review.user?.login ?? null,
    commitId: review.commit_id ?? null,
  }));
}

/** Machine-readable marker that makes a published review recognisable on a re-run (design §5.4). */
export function reviewMarker(headSha: string): string {
  return `<!-- ghw:review:${headSha} -->`;
}

export function hasReviewMarker(reviews: readonly ReviewSummary[], marker: string): boolean {
  return reviews.some((review) => typeof review.body === "string" && review.body.includes(marker));
}

export interface InlineComment {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  body: string;
}

export async function createPullRequestReview(
  client: GitHubClient,
  input: { repo: string; number: number; commitId: string; body: string; comments: readonly InlineComment[] },
): Promise<{ id: number; htmlUrl: string }> {
  const { owner, name } = parseRepo(input.repo);
  const payload: Record<string, unknown> = {
    commit_id: input.commitId,
    body: input.body,
    // Personal-token reviews can only be COMMENT: authors cannot approve or request changes on
    // their own pull requests (docs/research §D2), and the user asked for opinions only (ADR 0002).
    event: "COMMENT",
  };
  if (input.comments.length > 0) {
    payload.comments = input.comments.map((comment) => ({
      path: comment.path,
      line: comment.line,
      side: comment.side,
      body: comment.body,
    }));
  }
  const raw = await client.request<Record<string, any>>(
    "POST",
    `/repos/${owner}/${name}/pulls/${input.number}/reviews`,
    { body: payload },
  );
  return { id: Number(raw.id), htmlUrl: String(raw.html_url ?? "") };
}

export async function createIssueComment(
  client: GitHubClient,
  input: { repo: string; number: number; body: string },
): Promise<{ id: number; htmlUrl: string }> {
  const { owner, name } = parseRepo(input.repo);
  const raw = await client.request<Record<string, any>>(
    "POST",
    `/repos/${owner}/${name}/issues/${input.number}/comments`,
    { body: { body: input.body } },
  );
  return { id: Number(raw.id), htmlUrl: String(raw.html_url ?? "") };
}

export async function listIssueComments(
  client: GitHubClient,
  input: { repo: string; number: number; limit?: number },
): Promise<{ id: number; body: string | null; login: string | null }[]> {
  const { owner, name } = parseRepo(input.repo);
  const raw = await client.request<Record<string, any>[]>(
    "GET",
    `/repos/${owner}/${name}/issues/${input.number}/comments?per_page=${Math.min(input.limit ?? 100, 100)}`,
  );
  return raw.map((comment) => ({
    id: Number(comment.id),
    body: typeof comment.body === "string" ? comment.body : null,
    login: comment.user?.login ?? null,
  }));
}

export interface OpenPullRequest {
  number: number;
  htmlUrl: string;
  draft: boolean;
  headRef: string;
}

/** Does a pull request from this branch already exist? The gate against opening a second one. */
export async function findOpenPullRequest(
  client: GitHubClient,
  input: { repo: string; head: string; base?: string },
): Promise<OpenPullRequest | null> {
  const { owner, name } = parseRepo(input.repo);
  const query = new URLSearchParams({ state: "open", head: `${owner}:${input.head}` });
  if (input.base) query.set("base", input.base);
  const raw = await client.request<Record<string, any>[]>("GET", `/repos/${owner}/${name}/pulls?${query.toString()}`);
  const first = raw[0];
  if (!first) return null;
  return {
    number: Number(first.number),
    htmlUrl: String(first.html_url ?? ""),
    draft: first.draft === true,
    headRef: String(first.head?.ref ?? ""),
  };
}

/** Always a draft: the product is a proposal for a human to review, never a finished change. */
export async function createDraftPullRequest(
  client: GitHubClient,
  input: { repo: string; title: string; head: string; base: string; body: string },
): Promise<{ number: number; htmlUrl: string }> {
  const { owner, name } = parseRepo(input.repo);
  const raw = await client.request<Record<string, any>>("POST", `/repos/${owner}/${name}/pulls`, {
    body: {
      title: input.title,
      head: input.head,
      base: input.base,
      body: input.body,
      draft: true,
    },
  });
  return { number: Number(raw.number), htmlUrl: String(raw.html_url ?? "") };
}
