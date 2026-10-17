import type { GitHubClient } from "./client.ts";
import { parseRepo } from "../repo.ts";

/**
 * Issue、标签与协作者权限的 GitHub REST 调用（design §7 W2、§8.1）。
 * 只负责发请求与把原始 JSON 收敛成稳定形状，业务判定不在这里。
 */

/** 一个 issue 的快照；`isPullRequest` 表示这其实是 PR（GitHub 里 PR 也是 issue）。 */
export interface IssueInfo {
  number: number;
  title: string;
  body: string;
  state: string;
  locked: boolean;
  authorLogin: string;
  authorAssociation: string;
  labels: string[];
  isPullRequest: boolean;
  htmlUrl: string;
  comments: number;
}

/** 把 GitHub 原始 JSON 收敛成稳定形状：字段缺失一律给安全默认值，不抛错。 */
export function toIssueInfo(raw: Record<string, any>): IssueInfo {
  return {
    number: Number(raw.number),
    title: String(raw.title ?? ""),
    body: String(raw.body ?? ""),
    state: String(raw.state ?? "open"),
    locked: raw.locked === true,
    authorLogin: String(raw.user?.login ?? "unknown"),
    authorAssociation: String(raw.author_association ?? "NONE"),
    labels: Array.isArray(raw.labels)
      ? raw.labels.map((label: any) => (typeof label === "string" ? label : String(label?.name ?? ""))).filter(Boolean)
      : [],
    isPullRequest: raw.pull_request !== undefined && raw.pull_request !== null,
    htmlUrl: String(raw.html_url ?? ""),
    comments: Number(raw.comments ?? 0),
  };
}

export async function getIssue(client: GitHubClient, repo: string, number: number): Promise<IssueInfo> {
  const { owner, name } = parseRepo(repo);
  const raw = await client.request<Record<string, any>>("GET", `/repos/${owner}/${name}/issues/${number}`);
  return toIssueInfo(raw);
}

export interface RepoLabel {
  name: string;
  color: string | null;
  description: string | null;
}

/** 列出现有标签；per_page 上限 100。 */
export async function listRepoLabels(client: GitHubClient, repo: string, limit = 100): Promise<RepoLabel[]> {
  const { owner, name } = parseRepo(repo);
  const raw = await client.request<Record<string, any>[]>(
    "GET",
    `/repos/${owner}/${name}/labels?per_page=${Math.min(limit, 100)}`,
  );
  return raw.map((label) => ({
    name: String(label.name),
    color: typeof label.color === "string" ? label.color : null,
    description: typeof label.description === "string" ? label.description : null,
  }));
}

/** 创建仓库标签；调用方只在确实要应用这些标签时才建（design §7 W2）。 */
export async function createRepoLabel(
  client: GitHubClient,
  repo: string,
  label: { name: string; color?: string; description?: string },
): Promise<RepoLabel> {
  const { owner, name } = parseRepo(repo);
  const raw = await client.request<Record<string, any>>("POST", `/repos/${owner}/${name}/labels`, {
    body: {
      name: label.name,
      ...(label.color ? { color: label.color } : {}),
      ...(label.description ? { description: label.description } : {}),
    },
  });
  return { name: String(raw.name), color: raw.color ?? null, description: raw.description ?? null };
}

/** 只增不减：标签永远不会被移除或替换（design §7 W2）。 */
export async function addIssueLabels(
  client: GitHubClient,
  repo: string,
  number: number,
  labels: readonly string[],
): Promise<string[]> {
  const { owner, name } = parseRepo(repo);
  const raw = await client.request<Record<string, any>[]>("POST", `/repos/${owner}/${name}/issues/${number}/labels`, {
    body: { labels: [...labels] },
  });
  return raw.map((label) => String(label.name));
}

/**
 * 让自家评论可被机器识别的标记。`kind` 用来区分同一个 job 的多条评论（开工 ack 与后续结果通知），
 * 否则共用同一个标记会让第二条评论看起来像是第一条的重复（真机观察到过）。
 */
export function commentMarker(jobId: string, kind?: string): string {
  return kind ? `<!-- ghw:${jobId}:${kind} -->` : `<!-- ghw:${jobId} -->`;
}

/** 一条 issue 评论；取不到 body/login 时为 null，不做猜测（查标记只看 body）。 */
export interface IssueComment {
  id: number;
  body: string | null;
  login: string | null;
}

/** 列出 issue 评论；per_page 上限 100，用于提交前的标记查重。 */
export async function listIssueComments(
  client: GitHubClient,
  input: { repo: string; number: number; limit?: number },
): Promise<IssueComment[]> {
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

/** 发出 issue 评论；正文的幂等标记由调用方拼上。 */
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

/** 重跑与多实例下的查重：标记已在场就说明这次写回发生过，不再重复（design §5.4）。 */
export function hasCommentMarker(comments: readonly IssueComment[], marker: string): boolean {
  return comments.some((comment) => typeof comment.body === "string" && comment.body.includes(marker));
}

/** 仓库的少量元信息。 */
export interface RepoInfo {
  defaultBranch: string;
  private: boolean;
}

/** 取默认分支；字段缺失时退化为 main。 */
export async function getRepoDefaultBranch(client: GitHubClient, repo: string): Promise<string> {
  const { owner, name } = parseRepo(repo);
  const raw = await client.request<Record<string, any>>("GET", `/repos/${owner}/${name}`);
  return String(raw.default_branch ?? "main");
}

/** 仓库权限级别；none 表示非协作者或权限不足。 */
export type RepoPermission = "admin" | "write" | "read" | "none";

/**
 * 这个账号在该仓库实际持有什么权限？这是"此人是否有权授权开工"的权威口径：webhook payload 只点名
 * 操作者、从不说明他与仓库的关联，而 payload 字段本就是攻击者可控的（design §8.1）。
 * 非协作者会得到 404，直接解读为 none。
 */
export async function getCollaboratorPermission(
  client: GitHubClient,
  repo: string,
  login: string,
): Promise<RepoPermission> {
  const { owner, name } = parseRepo(repo);
  try {
    const raw = await client.request<Record<string, any>>(
      "GET",
      `/repos/${owner}/${name}/collaborators/${encodeURIComponent(login)}/permission`,
    );
    const permission = String(raw.permission ?? "none");
    return permission === "admin" || permission === "write" || permission === "read" ? permission : "none";
  } catch (error) {
    if ((error as { status?: number }).status === 404) return "none";
    throw error;
  }
}
