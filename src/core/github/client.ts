import type { Logger } from "../log.ts";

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
  /** Authenticated login, fetched once and cached (used for logs and self-comment filtering). */
  login(): Promise<string>;
}

/** Narrow fetch type so tests can inject a plain function without Bun's extra members. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function sleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

/**
 * Thin REST client (design §5.4). Reads are retried with backoff; writes are paced by the
 * separate write queue, so this client only retries 429/5xx/network problems.
 */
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
  let cachedLogin: string | null = null;

  async function once<T>(method: string, path: string, requestOptions: RequestOptions): Promise<Response> {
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
          logger.warn("github rate limit is low", { path, remaining, resource: response.headers.get("x-ratelimit-resource") });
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
      logger.debug("retrying github request", { method, path, attempt, delay });
      await sleep(delay);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  return {
    apiBase,
    request,
    async login() {
      if (cachedLogin) return cachedLogin;
      const user = await request<{ login: string }>("GET", "/user");
      cachedLogin = user.login;
      return cachedLogin;
    },
  };
}
