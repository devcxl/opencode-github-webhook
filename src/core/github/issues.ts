import type { GitHubClient } from "./client.ts";
import { parseRepo } from "../repo.ts";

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

/** Additive only: labels are never removed or replaced (design §7 W2). */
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
 * A machine-readable marker that makes our own comments recognisable. `kind` separates several
 * comments belonging to the same job (an acknowledgement and a later outcome notice), because one
 * shared marker would make the second comment look like a duplicate of the first (observed live).
 */
export function commentMarker(jobId: string, kind?: string): string {
  return kind ? `<!-- ghw:${jobId}:${kind} -->` : `<!-- ghw:${jobId} -->`;
}

export interface IssueComment {
  id: number;
  body: string | null;
  login: string | null;
}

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

export function hasCommentMarker(comments: readonly IssueComment[], marker: string): boolean {
  return comments.some((comment) => typeof comment.body === "string" && comment.body.includes(marker));
}

export interface RepoInfo {
  defaultBranch: string;
  private: boolean;
}

export async function getRepoDefaultBranch(client: GitHubClient, repo: string): Promise<string> {
  const { owner, name } = parseRepo(repo);
  const raw = await client.request<Record<string, any>>("GET", `/repos/${owner}/${name}`);
  return String(raw.default_branch ?? "main");
}

export type RepoPermission = "admin" | "write" | "read" | "none";

/**
 * What rights does this account actually hold in this repository? This is the authoritative form of
 * "is this person allowed to authorise work": webhook payloads name the actor but never state their
 * association with the repository, and payload fields are attacker-controlled anyway (design §8.1).
 * A non-collaborator answers 404, which simply means "none".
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
