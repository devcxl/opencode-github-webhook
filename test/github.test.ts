import { describe, expect, test } from "bun:test";
import { createLogger } from "../src/core/log.ts";
import { GitHubError, createGitHubClient } from "../src/core/github/client.ts";
import { createWriteQueue } from "../src/core/github/writeQueue.ts";
import { parseRepo } from "../src/core/repo.ts";
import {
  createPullRequestReview,
  hasReviewMarker,
  listPullRequestFiles,
  reviewMarker,
  toPullRequestInfo,
} from "../src/core/github/pulls.ts";

const logger = createLogger({ level: "error", write: () => {} });
/** sleep 桩：让重试路径在测试里瞬时跑完，不做真实等待。 */
const noWait = async () => {};

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

describe("github client", () => {
  test("sends an authenticated request with the API version header", async () => {
    const seen: { url: string; headers: Headers; method?: string }[] = [];
    const client = createGitHubClient({
      apiBase: "https://api.github.com",
      token: "secret-token",
      logger,
      sleep: noWait,
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), headers: new Headers(init?.headers), method: init?.method });
        return jsonResponse({ ok: true });
      },
    });

    await client.request("GET", "/repos/o/r/pulls/1");
    expect(seen[0]?.url).toBe("https://api.github.com/repos/o/r/pulls/1");
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer secret-token");
    expect(seen[0]?.headers.get("x-github-api-version")).toBe("2022-11-28");
  });

  test("retries 5xx responses and then succeeds", async () => {
    let calls = 0;
    const client = createGitHubClient({
      apiBase: "https://api.github.com",
      token: "t",
      logger,
      sleep: noWait,
      fetchImpl: async () => {
        calls += 1;
        return calls < 3 ? jsonResponse({ message: "boom" }, 502) : jsonResponse({ number: 1 });
      },
    });
    const result = await client.request<{ number: number }>("GET", "/x");
    expect(result.number).toBe(1);
    expect(calls).toBe(3);
  });

  test("does not retry a 4xx and reports the API message", async () => {
    let calls = 0;
    const client = createGitHubClient({
      apiBase: "https://api.github.com",
      token: "t",
      logger,
      sleep: noWait,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ message: "Can not approve your own pull request" }, 422);
      },
    });
    await expect(client.request("POST", "/x", { body: {} })).rejects.toThrow(GitHubError);
    expect(calls).toBe(1);
  });

  test("surfaces the retry-after delay for 429", async () => {
    const client = createGitHubClient({
      apiBase: "https://api.github.com",
      token: "t",
      logger,
      sleep: noWait,
      maxAttempts: 1,
      fetchImpl: async () => jsonResponse({ message: "slow down" }, 429, { "retry-after": "7" }),
    });
    await expect(client.request("GET", "/x")).rejects.toMatchObject({ status: 429, retryAfterMs: 7000 });
  });

  test("204 responses resolve to undefined", async () => {
    const client = createGitHubClient({
      apiBase: "https://api.github.com",
      token: "t",
      logger,
      sleep: noWait,
      fetchImpl: async () => new Response(null, { status: 204 }),
    });
    expect(await client.request("DELETE", "/x")).toBeUndefined();
  });

  test("caches the authenticated login", async () => {
    let calls = 0;
    const client = createGitHubClient({
      apiBase: "https://api.github.com",
      token: "t",
      logger,
      sleep: noWait,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ login: "devcxl" });
      },
    });
    expect(await client.login()).toBe("devcxl");
    expect(await client.login()).toBe("devcxl");
    expect(calls).toBe(1);
  });
});

describe("write queue", () => {
  test("serializes writes and keeps at least the minimum interval", async () => {
    let clock = 0;
    const started: string[] = [];
    const starts: number[] = [];
    const queue = createWriteQueue({
      minIntervalMs: 1000,
      logger,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    const all = Promise.all(
      ["a", "b", "c"].map((label) =>
        queue.run(label, async () => {
          started.push(label);
          starts.push(clock);
        }),
      ),
    );
    await all;
    expect(started).toEqual(["a", "b", "c"]);
    expect(starts).toEqual([0, 1000, 2000]);
    expect(queue.pending).toBe(0);
  });

  test("a failing write does not break the queue", async () => {
    const order: string[] = [];
    const queue = createWriteQueue({ minIntervalMs: 0, logger, now: () => 0, sleep: noWait });
    const failing = queue.run("bad", async () => {
      order.push("bad");
      throw new Error("nope");
    });
    const good = queue.run("good", async () => {
      order.push("good");
      return 1;
    });
    await expect(failing).rejects.toThrow("nope");
    expect(await good).toBe(1);
    expect(order).toEqual(["bad", "good"]);
  });
});

describe("pull request helpers", () => {
  test("parses owner and name", () => {
    expect(parseRepo("devcxl/opencode-github-webhook")).toEqual({ owner: "devcxl", name: "opencode-github-webhook" });
    expect(() => parseRepo("broken")).toThrow(/invalid repository name/);
  });

  test("normalizes a pull request payload and detects forks", () => {
    const info = toPullRequestInfo("devcxl/r", {
      number: 3,
      title: "t",
      body: null,
      draft: false,
      state: "open",
      html_url: "https://github.com/devcxl/r/pull/3",
      user: { login: "devcxl" },
      author_association: "OWNER",
      head: { sha: "abc", ref: "feat", repo: { full_name: "other/r" } },
      base: { sha: "def", ref: "main" },
      changed_files: 2,
      additions: 10,
      deletions: 4,
    });
    expect(info).toMatchObject({ number: 3, fromFork: true, changedFiles: 2, baseRef: "main", body: "" });
  });

  test("lists files and marks reviews by marker", async () => {
    const calls: string[] = [];
    const client = createGitHubClient({
      apiBase: "https://api.github.com",
      token: "t",
      logger,
      sleep: noWait,
      fetchImpl: async (url) => {
        calls.push(String(url));
        if (String(url).includes("/files")) {
          return jsonResponse([{ filename: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@", additions: 1, deletions: 0 }]);
        }
        return jsonResponse([]);
      },
    });

    const files = await listPullRequestFiles(client, "devcxl/r", 3);
    expect(files[0]).toMatchObject({ filename: "src/a.ts", patch: "@@ -1 +1 @@" });
    expect(calls[0]).toContain("/repos/devcxl/r/pulls/3/files?per_page=100");

    const marker = reviewMarker("abc");
    expect(hasReviewMarker([{ id: 1, state: "COMMENTED", body: `hi\n${marker}`, login: "devcxl", commitId: "abc" }], marker)).toBe(true);
    expect(hasReviewMarker([{ id: 2, state: "COMMENTED", body: "other", login: "x", commitId: "abc" }], marker)).toBe(false);
  });

  test("creates a COMMENT review with inline comments", async () => {
    let captured: Record<string, any> | null = null;
    const client = createGitHubClient({
      apiBase: "https://api.github.com",
      token: "t",
      logger,
      sleep: noWait,
      fetchImpl: async (_url, init) => {
        captured = JSON.parse(String(init?.body));
        return jsonResponse({ id: 99, html_url: "https://github.com/x/y/pull/1#pullrequestreview-99" });
      },
    });

    const result = await createPullRequestReview(client, {
      repo: "devcxl/r",
      number: 1,
      commitId: "abc",
      body: "summary",
      comments: [{ path: "src/a.ts", line: 12, side: "RIGHT", body: "nit: rename" }],
    });
    expect(result.id).toBe(99);
    expect(captured).toMatchObject({
      commit_id: "abc",
      event: "COMMENT",
      comments: [{ path: "src/a.ts", line: 12, side: "RIGHT", body: "nit: rename" }],
    });
  });
});
