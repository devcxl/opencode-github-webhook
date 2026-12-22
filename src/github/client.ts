import type { Logger } from "../log.ts";

/**
 * GitHub REST 薄客户端：只负责请求、重试与限流观测。转发通道只用它创建/清理 dev webhook。
 */

/** 非 2xx 响应抛出；retryAfterMs 来自 Retry-After / X-RateLimit-Reset。 */
export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export interface RequestOptions {
  body?: unknown;
  accept?: string;
  signal?: AbortSignal;
}

export interface GitHubClient {
  readonly apiBase: string;
  request<T>(method: string, path: string, options?: RequestOptions): Promise<T>;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function sleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 解析 Retry-After / X-RateLimit-Reset，得到毫秒退避（下限 1s、上限 60s）。 */
function retryAfterFrom(headers: Headers): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000);
  }
  const reset = headers.get("x-ratelimit-reset");
  if (headers.get("x-ratelimit-remaining") === "0" && reset) {
    const resetMs = Number(reset) * 1000;
    if (Number.isFinite(resetMs)) return Math.min(Math.max(resetMs - Date.now(), 1000), 60_000);
  }
  return undefined;
}

/** 薄 REST 客户端：重试 429/5xx/网络错误，其他 4xx 直接抛出。 */
export function createGitHubClient(options: {
  apiBase: string;
  token: string;
  logger: Logger;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}): GitHubClient {
  const apiBase = options.apiBase.replace(/\/$/, "");
  const logger = options.logger;
  const doFetch: FetchLike = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? sleepFor;
  const maxAttempts = options.maxAttempts ?? 3;

  async function once(method: string, path: string, requestOptions: RequestOptions): Promise<Response> {
    const headers = new Headers({
      authorization: `Bearer ${options.token}`,
      accept: requestOptions.accept ?? "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "opencode-github-webhook",
    });
    if (requestOptions.body !== undefined) headers.set("content-type", "application/json");

    return await doFetch(`${apiBase}${path}`, {
      method,
      headers,
      body: requestOptions.body === undefined ? undefined : JSON.stringify(requestOptions.body),
      signal: requestOptions.signal,
    });
  }

  async function request<T>(method: string, path: string, requestOptions: RequestOptions = {}): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response = await once(method, path, requestOptions);

        const remaining = response.headers.get("x-ratelimit-remaining");
        if (remaining !== null && Number(remaining) < 100) {
          logger.warn("GitHub 客户端：rate limit 余量偏低", {
            path,
            remaining,
            resource: response.headers.get("x-ratelimit-resource"),
          });
        }

        if (response.status === 204) return undefined as T;

        const text = await response.text();
        if (response.ok) return (text ? JSON.parse(text) : undefined) as T;

        const retryAfterMs = retryAfterFrom(response.headers);
        const retryable = response.status === 429 || response.status >= 500;
        const message = `${method} ${path} failed with ${response.status}: ${text.slice(0, 300)}`;

        if (!retryable || attempt === maxAttempts) {
          throw new GitHubError(message, response.status, retryAfterMs);
        }
        lastError = new GitHubError(message, response.status, retryAfterMs);
      } catch (error) {
        if (error instanceof GitHubError && !(error.status === 429 || error.status >= 500)) throw error;
        lastError = error;
        if (attempt === maxAttempts) break;
      }

      const delay = Math.min(500 * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * 200);
      await sleep(delay);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  return { apiBase, request };
}
