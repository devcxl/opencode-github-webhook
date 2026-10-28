import type { GitHubClient } from "./client.ts";
import { parseRepo } from "../repo.ts";

/**
 * PR 的读取与写回：review（固定 COMMENT）、草稿 PR、以及提交前的查重（design §5.4）。
 * 永不 merge——这里没有、也不该出现任何 merge 调用。
 */

/** PR 快照；fromFork 表示 head 来自别的仓库（如 fork）。 */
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

/** 收敛原始 JSON；`head.repo` 为 null（fork 已删）也判为 fork，宁严勿宽。 */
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

/** 列出变更文件及其 patch；patch 可能为 null（如二进制文件或过大的 diff），调用方需按"不可评论"处理。 */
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

/** 已存在的 review，用于提交前查重。 */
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

/** 机器可读的标记，让已发布的 review 在重跑时能被认出来（design §5.4）。 */
export function reviewMarker(headSha: string): string {
  return `<!-- ghw:review:${headSha} -->`;
}

/** 提交前的查重：该 head 的 review 已经发过就不再发一遍。 */
export function hasReviewMarker(reviews: readonly ReviewSummary[], marker: string): boolean {
  return reviews.some((review) => typeof review.body === "string" && review.body.includes(marker));
}

export interface InlineComment {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  body: string;
}

/** 提交一次 review；行内评论随 review 一起发出，可评论行由调用方先行过滤。 */
export async function createPullRequestReview(
  client: GitHubClient,
  input: { repo: string; number: number; commitId: string; body: string; comments: readonly InlineComment[] },
): Promise<{ id: number; htmlUrl: string }> {
  const { owner, name } = parseRepo(input.repo);
  const payload: Record<string, unknown> = {
    commit_id: input.commitId,
    body: input.body,
    // 个人 token 的 review 只能是 COMMENT：作者无法给自己的 PR approve 或 request changes
    // （docs/research §D2），而且用户要的就是意见本身（ADR 0002）。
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

export interface OpenPullRequest {
  number: number;
  htmlUrl: string;
  draft: boolean;
  headRef: string;
}

/** 这个分支是否已经有开着的 PR？这是"不开第二个 PR"的闸门。 */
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

/** 永远是草稿：产物是给人 review 的提案，不是已完成的改动。 */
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
