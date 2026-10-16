import { describe, expect, test } from "bun:test";
import { validateConfig, type Config } from "../src/core/config.ts";
import { createGitHubClient, type FetchLike } from "../src/core/github/client.ts";
import { createWriteQueue } from "../src/core/github/writeQueue.ts";
import { buildPullRequestBody, createPublisher, type Publisher } from "../src/core/jobs/publish.ts";
import { createLogger } from "../src/core/log.ts";
import { runGitOrThrow } from "../src/core/workspace/git.ts";
import { pushBranch } from "../src/core/workspace/push.ts";
import { makeGitFixture, tempDir } from "./helpers.ts";

const REPO = "devcxl/xxxxxxxx";
const logger = createLogger({ level: "error", write: () => {} });
const ISSUE = 3;

interface Call {
  method: string;
  url: string;
  body: any;
}

let calls: Call[];
let openPullRequests: { number: number; html_url: string; draft: boolean; head: { ref: string } }[];
let comments: { id: number; body: string; user: { login: string } }[];

function reset(options: { openPullRequests?: typeof openPullRequests; comments?: typeof comments } = {}) {
  calls = [];
  openPullRequests = options.openPullRequests ?? [];
  comments = options.comments ?? [];
}

function makeGithub(): ReturnType<typeof createGitHubClient> {
  const fetchImpl: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const href = String(url);
    const path = href.split("?")[0]!;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: href, body });

    if (method === "GET" && path.endsWith(`/repos/${REPO}/pulls`)) return Response.json(openPullRequests);
    if (method === "POST" && path.endsWith(`/repos/${REPO}/pulls`)) {
      return Response.json({ number: 42, html_url: `https://github.com/${REPO}/pull/42` });
    }
    if (method === "GET" && /\/issues\/\d+\/comments$/.test(path)) return Response.json(comments);
    if (method === "POST" && /\/issues\/\d+\/comments$/.test(path)) {
      comments.push({ id: 500 + comments.length, body: String(body?.body), user: { login: "devcxl" } });
      return Response.json({ id: 500, html_url: `https://github.com/${REPO}/issues/${ISSUE}#issuecomment-500` });
    }
    throw new Error(`unexpected request ${method} ${href}`);
  };
  return createGitHubClient({ apiBase: "https://api.github.com", token: "fake", logger, sleep: async () => {}, fetchImpl });
}

function makeConfig(dryRun = false): Config {
  return validateConfig({ dryRun, repos: { [REPO]: { baseBranch: "main" } } });
}

/** A real push path against the fixture's bare repository. */
function makePublisher(
  fixture: Awaited<ReturnType<typeof makeGitFixture>>,
  dryRun = false,
): Publisher {
  return createPublisher({
    config: makeConfig(dryRun),
    github: makeGithub(),
    writes: createWriteQueue({ minIntervalMs: 0, logger, sleep: async () => {}, now: () => 0 }),
    logger,
    push: ({ repo, branch }) =>
      pushBranch({
        repo,
        branch,
        remoteUrl: `file://${fixture.remote}`,
        token: "unused",
        localPath: fixture.clone,
        worktreesRoot: tempDir("ghw-publish-wt-"),
        logger,
      }),
  });
}

async function makeBranch(fixture: Awaited<ReturnType<typeof makeGitFixture>>, branch: string, file: string, content: string) {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const { dirname, join } = await import("node:path");
  await runGitOrThrow(["checkout", "-B", branch], { cwd: fixture.clone });
  await mkdir(dirname(join(fixture.clone, file)), { recursive: true });
  await writeFile(join(fixture.clone, file), content);
  await runGitOrThrow(["add", "-A"], { cwd: fixture.clone });
  await runGitOrThrow(["commit", "-m", `Fix #${ISSUE}: ${file}`], { cwd: fixture.clone });
  const sha = (await runGitOrThrow(["rev-parse", "HEAD"], { cwd: fixture.clone })).stdout.trim();
  await runGitOrThrow(["checkout", "main"], { cwd: fixture.clone });
  return sha;
}

function publishInput(fixture: Awaited<ReturnType<typeof makeGitFixture>>) {
  return {
    jobId: "job-1",
    repo: REPO,
    issueNumber: ISSUE,
    issueTitle: "导出评审结果为 Markdown",
    branch: "gh-bot/issue-3",
    baseRef: "main",
    summary: "新增了导出命令与测试",
    commits: 1,
    changedFiles: "3 files changed, 40 insertions(+)",
    testCommand: "bun test",
    tests: { command: "bun test", exitCode: 0, durationMs: 1600, outputTail: "all pass", timedOut: false },
    sessionId: "ses_1",
    cost: { usd: 0, tokens: 12_345 },
  };
}

describe("publisher: pushing and opening the draft pull request", () => {
  test("pushes our branch, leaves the base alone and opens a draft pull request", async () => {
    const fixture = await makeGitFixture();
    const sha = await makeBranch(fixture, "gh-bot/issue-3", "src/fix.ts", "export const guard = true;\n");
    // The fixture's local clone is ahead of its remote, so the honest check is "the remote's base
    // branch is exactly what it was before we published".
    const remoteBaseBefore = (
      await runGitOrThrow(["ls-remote", "--heads", `file://${fixture.remote}`, "main"], { cwd: fixture.clone })
    ).stdout.trim();
    reset();

    const result = await makePublisher(fixture).publish(publishInput(fixture));

    expect(result).toMatchObject({ outcome: "published", prNumber: 42 });
    // The branch is on the remote; the base branch is untouched.
    const remoteHeads = await runGitOrThrow(["ls-remote", "--heads", `file://${fixture.remote}`], { cwd: fixture.clone });
    expect(remoteHeads.stdout).toContain("refs/heads/gh-bot/issue-3");
    expect(remoteHeads.stdout).toContain(remoteBaseBefore);

    const posts = calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(1);
    const body = posts[0]!.body;
    expect(body).toMatchObject({ draft: true, head: "gh-bot/issue-3", base: "main" });
    expect(String(body.title)).toBe(`#${ISSUE} 导出评审结果为 Markdown`);
    expect(String(body.body)).toContain("新增了导出命令与测试");
    expect(String(body.body)).toContain("`bun test` → 通过（exit 0，1.6s）");
    expect(String(body.body)).toContain("3 files changed, 40 insertions(+)");
    expect(String(body.body)).toContain("12345 tokens");
    expect(String(body.body)).toContain("会话 ses_1");
    // Never, under any circumstance, a merge.
    expect(calls.some((call) => /merge|auto_merge/i.test(call.url))).toBe(false);
    expect(String(body.title) + String(body.body)).not.toContain("merge");
    void sha;
  });

  test("does not push or open anything when a pull request from this branch is already open", async () => {
    const fixture = await makeGitFixture();
    await makeBranch(fixture, "gh-bot/issue-3", "src/fix.ts", "export const guard = true;\n");
    reset({
      openPullRequests: [{ number: 11, html_url: `https://github.com/${REPO}/pull/11`, draft: true, head: { ref: "gh-bot/issue-3" } }],
    });

    const result = await makePublisher(fixture).publish(publishInput(fixture));

    expect(result).toMatchObject({ outcome: "pr-exists", prUrl: `https://github.com/${REPO}/pull/11` });
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
    const remoteHeads = await runGitOrThrow(["ls-remote", "--heads", `file://${fixture.remote}`], { cwd: fixture.clone });
    expect(remoteHeads.stdout).not.toContain("gh-bot/issue-3"); // nothing was pushed either
  });

  test("never forces: a diverged remote branch is refused instead of overwritten", async () => {
    const fixture = await makeGitFixture();
    await makeBranch(fixture, "gh-bot/issue-3", "src/ours.ts", "export const ours = 1;\n");
    // Someone else already published that branch name with different content.
    const other = tempDir("ghw-other-");
    await runGitOrThrow(["clone", `file://${fixture.remote}`, other], { cwd: tempDir("ghw-clone-root-") });
    await runGitOrThrow(["checkout", "-B", "gh-bot/issue-3"], { cwd: other });
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    await mkdir(join(other, "src"), { recursive: true });
    await writeFile(join(other, "src/theirs.ts"), "export const theirs = 1;\n");
    await runGitOrThrow(["add", "-A"], { cwd: other });
    await runGitOrThrow(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "their work"], { cwd: other });
    await runGitOrThrow(["push", "origin", "gh-bot/issue-3"], { cwd: other });
    const theirsBefore = (
      await runGitOrThrow(["ls-remote", "--heads", `file://${fixture.remote}`, "gh-bot/issue-3"], { cwd: fixture.clone })
    ).stdout.trim();
    reset();

    const failure = await makePublisher(fixture)
      .publish(publishInput(fixture))
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain("git push");
    const theirsAfter = (
      await runGitOrThrow(["ls-remote", "--heads", `file://${fixture.remote}`, "gh-bot/issue-3"], { cwd: fixture.clone })
    ).stdout.trim();
    expect(theirsAfter).toBe(theirsBefore); // their work is intact
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });

  test("dry run touches neither git nor GitHub", async () => {
    const fixture = await makeGitFixture();
    await makeBranch(fixture, "gh-bot/issue-3", "src/fix.ts", "export const guard = true;\n");
    reset();

    const result = await makePublisher(fixture, true).publish(publishInput(fixture));

    expect(result).toEqual({ outcome: "dry-run" });
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
    const remoteHeads = await runGitOrThrow(["ls-remote", "--heads", `file://${fixture.remote}`], { cwd: fixture.clone });
    expect(remoteHeads.stdout).not.toContain("gh-bot/issue-3");
  });
});

describe("publisher: comments", () => {
  test("acknowledges once per job", async () => {
    const fixture = await makeGitFixture();
    reset();
    const publisher = makePublisher(fixture);

    expect(await publisher.acknowledge({ repo: REPO, number: ISSUE, jobId: "job-1", branch: "gh-bot/issue-3" })).toBe(true);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    const posted = calls.find((call) => call.method === "POST")!;
    expect(String(posted.body.body)).toContain("已受理");
    expect(String(posted.body.body)).toContain("gh-bot/issue-3");
    expect(String(posted.body.body)).toContain("<!-- ghw:job-1:ack -->");

    // A retried job finds its own marker and stays quiet.
    reset({ comments: [{ id: 1, body: "earlier\n<!-- ghw:job-1:ack -->", user: { login: "devcxl" } }] });
    expect(await publisher.acknowledge({ repo: REPO, number: ISSUE, jobId: "job-1", branch: "gh-bot/issue-3" })).toBe(false);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });

  test("an outcome notice is not mistaken for the acknowledgement", async () => {
    const fixture = await makeGitFixture();
    reset();
    const publisher = makePublisher(fixture);
    const issue = { repo: REPO, number: ISSUE, jobId: "job-1" };

    await publisher.acknowledge({ ...issue, branch: "gh-bot/issue-3" });
    await publisher.notice({ ...issue, result: { outcome: "needs_info", branch: null, summary: "缺信息", answer: null, blockers: ["版本？"] } });

    const posts = calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(2); // one acknowledgement, one notice — same job, different markers
    expect(String(posts[0]!.body.body)).toContain("<!-- ghw:job-1:ack -->");
    expect(String(posts[1]!.body.body)).toContain("<!-- ghw:job-1:notice -->");

    // Re-running the same job posts neither of them again.
    reset({ comments: posts.map((post, index) => ({ id: index, body: String(post.body.body), user: { login: "devcxl" } })) });
    expect(await publisher.acknowledge({ ...issue, branch: "gh-bot/issue-3" })).toBe(false);
    expect(
      await publisher.notice({ ...issue, result: { outcome: "needs_info", branch: null, summary: "缺信息", answer: null, blockers: [] } }),
    ).toBe(false);
  });

  test("a dry run posts no comment at all", async () => {
    const fixture = await makeGitFixture();
    reset();
    expect(
      await makePublisher(fixture, true).acknowledge({ repo: REPO, number: ISSUE, jobId: "job-1", branch: "gh-bot/issue-3" }),
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("pull request body", () => {
  test("describes a missing or red test command honestly", () => {
    const withoutTests = buildPullRequestBody({
      issueNumber: 3,
      issueTitle: "t",
      branch: "b",
      baseRef: "main",
      summary: "s",
      commits: 1,
      changedFiles: "",
      tests: null,
      sessionId: "ses_1",
    });
    expect(withoutTests).toContain("未配置测试命令");
    expect(withoutTests).toContain("无改动统计");

    const red = buildPullRequestBody({
      issueNumber: 3,
      issueTitle: "t",
      branch: "b",
      baseRef: "main",
      summary: "s",
      commits: 2,
      changedFiles: "1 file changed",
      testCommand: "bun test",
      tests: { command: "bun test", exitCode: 7, durationMs: 900, outputTail: "", timedOut: false },
      sessionId: "ses_1",
    });
    expect(red).toContain("**失败**（exit 7，0.9s）");
    expect(red).toContain("2 个提交");
    expect(red).toContain("1 file changed");
  });
});
