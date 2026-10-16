import { describe, expect, test } from "bun:test";
import { validateConfig, type Config } from "../src/core/config.ts";
import { createGitHubClient } from "../src/core/github/client.ts";
import { createWriteQueue } from "../src/core/github/writeQueue.ts";
import { buildReviewBody, createReviewHandler, type ProvisionRequest } from "../src/core/jobs/review.ts";
import type { JobOutcome } from "../src/core/jobs/types.ts";
import { createLogger } from "../src/core/log.ts";
import type { BotSessionRuntime, CreateSessionInput, WaitOptions } from "../src/core/session/runtime.ts";
import { budgetDay, recordBudgetUsage } from "../src/core/store/budget.ts";
import { openDatabase, listJobEvents } from "../src/core/store/db.ts";
import { getJob, handleDelivery } from "../src/core/store/jobs.ts";
import { createWorkerLoop } from "../src/host/loop.ts";
import type { JobHandler } from "../src/core/jobs/types.ts";
import type { Workspace } from "../src/core/workspace/provision.ts";
import { tempDbPath } from "./helpers.ts";

const REPO = "devcxl/xxxxxxxx";
const HEAD_SHA = "abc123";
const PATCH = ["@@ -10,7 +10,9 @@ export function handler() {", "  const a = 1;", "-  const b = 2;", "+  const b = 3;", "+  const c = 4;", "   return a + b;", " }"].join("\n");

const logger = createLogger({ level: "error", write: () => {} });

function makeConfig(overrides: { dryRun?: boolean; perJobUsd?: number; dailyUsd?: number } = {}): Config {
  return validateConfig({
    dryRun: overrides.dryRun ?? true,
    limits: {
      reviewTimeoutMs: 1000,
      ...(overrides.perJobUsd === undefined ? {} : { perJobUsd: overrides.perJobUsd }),
      ...(overrides.dailyUsd === undefined ? {} : { dailyUsd: overrides.dailyUsd }),
    },
    repos: { [REPO]: { review: { maxChangedFiles: 40, maxDiffLines: 5000, minSeverity: "minor" } } },
  });
}

interface Fakes {
  githubCalls: { method: string; url: string; body: unknown }[];
  prompts: { sessionID: string; text: string }[];
  created: CreateSessionInput[];
  waits: WaitOptions[];
  interrupts: string[];
  workspacesRemoved: string[];
}

function makeFakes(options: {
  text: string | string[];
  reviews?: unknown[];
  pr?: Record<string, unknown>;
  guardActive?: boolean;
  costUsd?: number;
  costTokens?: number;
  waitMs?: number;
}): Fakes {
  const fakes: Fakes = { githubCalls: [], prompts: [], created: [], waits: [], interrupts: [], workspacesRemoved: [] };
  queueTexts = Array.isArray(options.text) ? [...options.text] : [options.text];
  lastMessageId = null;
  messageCounter = 0;
  fakesState = {
    texts: queueTexts,
    reviews: options.reviews ?? [],
    pr: options.pr ?? {},
    guardActive: options.guardActive ?? true,
    costUsd: options.costUsd ?? 0.0123,
    costTokens: options.costTokens ?? 4567,
    waitMs: options.waitMs ?? 0,
    fakes,
  };
  return fakes;
}

let queueTexts: string[] = [];
let lastMessageId: string | null = null;
let messageCounter = 0;
let fakesState: {
  texts: string[];
  reviews: unknown[];
  pr: Record<string, unknown>;
  guardActive: boolean;
  costUsd: number;
  costTokens: number;
  waitMs: number;
  fakes: Fakes;
};

function pullPayload(overrides: Record<string, unknown> = {}) {
  return {
    number: 7,
    title: "feat: add handler",
    body: "Closes #3",
    draft: false,
    state: "open",
    html_url: "https://github.com/devcxl/xxxxxxxx/pull/7",
    user: { login: "devcxl" },
    author_association: "OWNER",
    head: { sha: HEAD_SHA, ref: "feature/handler", repo: { full_name: REPO } },
    base: { sha: "base000", ref: "main" },
    changed_files: 1,
    additions: 5,
    deletions: 1,
    ...overrides,
  };
}

function makeGithub() {
  return createGitHubClient({
    apiBase: "https://api.github.com",
    token: "fake-token",
    logger,
    sleep: async () => {},
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";
      const href = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      fakesState.fakes.githubCalls.push({ method, url: href, body });

      if (method === "GET" && href.endsWith(`/pulls/7`)) {
        return Response.json(pullPayload(fakesState.pr));
      }
      if (method === "GET" && href.includes(`/pulls/7/files`)) {
        return Response.json([{ filename: "app.ts", status: "modified", patch: PATCH, additions: 2, deletions: 1 }]);
      }
      if (method === "GET" && href.includes(`/pulls/7/reviews`)) {
        return Response.json(fakesState.reviews);
      }
      if (method === "POST" && href.endsWith(`/pulls/7/reviews`)) {
        return Response.json({ id: 4242, html_url: "https://github.com/x/y/pull/7#pullrequestreview-4242" });
      }
      if (method === "GET" && href.includes(`/issues/7/comments`)) return Response.json([]);
      if (method === "POST" && href.includes(`/issues/7/comments`)) {
        return Response.json({ id: 777, html_url: "https://github.com/x/y/issues/7#issuecomment-777" });
      }
      throw new Error(`unexpected request ${method} ${href}`);
    },
  });
}

function makeRuntime(): BotSessionRuntime {
  return {
    async createSession(input) {
      fakesState.fakes.created.push(input);
      return { id: "ses_test_1" };
    },
    async ensureLocationActive() {
      return fakesState.guardActive;
    },
    async prompt(sessionID, text) {
      fakesState.fakes.prompts.push({ sessionID, text });
    },
    async wait(_sessionID, options) {
      fakesState.fakes.waits.push(options);
      // A real session takes time; the budget poller needs a window to observe it.
      if (fakesState.waitMs > 0) await new Promise((resolve) => setTimeout(resolve, fakesState.waitMs));
      return "idle";
    },
    async interrupt(sessionID) {
      fakesState.fakes.interrupts.push(sessionID);
    },
    lastAssistantMessageId() {
      return lastMessageId;
    },
    async waitForAssistantText() {
      lastMessageId = `msg_${++messageCounter}`;
      return fakesState.texts.shift() ?? "";
    },
    async cost() {
      return { usd: fakesState.costUsd, tokens: fakesState.costTokens };
    },
    ownsSession() {
      return true;
    },
    forget() {},
  };
}

async function runJob(config: Config): Promise<{ outcome: JobOutcome; db: ReturnType<typeof openDatabase>; jobId: string }> {
  return await runJobWithDatabase(openDatabase(tempDbPath()), config);
}

async function runJobWithDatabase(
  db: ReturnType<typeof openDatabase>,
  config: Config,
): Promise<{ outcome: JobOutcome; db: ReturnType<typeof openDatabase>; jobId: string }> {
  const jobId = "job-1";
  handleDelivery(db, {
    deliveryId: jobId,
    event: "pull_request",
    action: "opened",
    repo: REPO,
    hookId: null,
    sender: "devcxl",
    payload: JSON.stringify({ action: "opened", repository: { full_name: REPO } }),
    queueMax: 10,
    kind: "review",
    dedupeKey: `review:${REPO}#7@${HEAD_SHA}`,
    targetNumber: 7,
    headSha: HEAD_SHA,
  });

  const handler = createReviewHandler({
    config,
    github: makeGithub(),
    writes: createWriteQueue({ minIntervalMs: 0, logger, sleep: async () => {}, now: () => 0 }),
    runtime: makeRuntime(),
    worktreesRoot: "/tmp/ghw-test-worktrees",
    gitToken: "fake-token",
    provision: async (request: ProvisionRequest): Promise<Workspace> =>
      ({
        path: `/tmp/ghw-test-worktrees/${request.jobId}`,
        sourceRepo: "/tmp/ghw-test-repo",
        baseSha: "base000",
        headSha: HEAD_SHA,
        diffPath: "/tmp/ghw-test-worktrees/job-1/.ghw/pr.diff",
        changedFilesPath: "/tmp/ghw-test-worktrees/job-1/.ghw/changed-files.txt",
        diffLines: 7,
        truncated: false,
      }) satisfies Workspace,
    remove: async (workspace) => {
      fakesState.fakes.workspacesRemoved.push(workspace.path);
    },
  });

  // Run through the real worker loop so the test also covers claim -> handler -> finishJob.
  let captured: JobOutcome | null = null;
  const wrapped: JobHandler = async (job, context) => {
    const outcome = await handler(job, context);
    captured = outcome;
    return outcome;
  };
  const loop = createWorkerLoop({ config, db, logger, handlers: { review: wrapped } });
  await loop.runOnce();
  if (!captured) throw new Error("the worker loop did not run the job");
  return { outcome: captured, db, jobId };
}

const VALID_TEXT = [
  "Here is my review.",
  "```json",
  JSON.stringify({
    summary: "改动基本合理，但有一处边界问题。",
    verdict: "concerns",
    comments: [
      { path: "app.ts", line: 11, side: "RIGHT", severity: "major", body: "这里少了空值检查" },
      { path: "app.ts", line: 999, side: "RIGHT", severity: "minor", body: "这行不在 diff 内" },
      { path: "app.ts", line: 12, side: "RIGHT", severity: "nit", body: "低于阈值，应被过滤" },
    ],
  }),
  "```",
].join("\n");

describe("review body", () => {
  const review = { summary: "s", verdict: "ok" as const, comments: [] };

  test("shows tokens only when the provider reports no cost", () => {
    const body = buildReviewBody({ review, dropped: [], sessionId: "ses_x", headSha: "sha", cost: { usd: 0, tokens: 42 } });
    expect(body).toContain("42 tokens");
    expect(body).not.toContain("$");
    expect(body).toContain("<!-- ghw:review:sha -->");
  });

  test("lists degraded comments as quotes", () => {
    const body = buildReviewBody({
      review,
      dropped: [{ path: "a.ts", line: 5, side: "RIGHT", severity: "major", body: "boom" }],
      sessionId: "ses_x",
      headSha: "sha",
    });
    expect(body).toContain("以下 1 条意见无法定位到 diff 行");
    expect(body).toContain("`a.ts`:5 — **[major]** boom");
  });
});

describe("review job", () => {
  test("dry run: builds the prompt, gates the guard, publishes nothing", async () => {
    const fakes = makeFakes({ text: VALID_TEXT });
    const { outcome, db } = await runJob(makeConfig({ dryRun: true }));

    expect(outcome).toMatchObject({ status: "skipped", reason: "dry-run", sessionId: "ses_test_1" });

    const prompt = fakes.prompts[0]!.text;
    expect(prompt).toContain(".ghw/pr.diff");
    expect(prompt).toContain("<untrusted");
    expect(prompt).toContain("feat: add handler");
    expect(prompt).toContain('"severity": "nit | minor | major | blocking"');
    // The prompt must state which new-file line numbers may be targeted.
    expect(prompt).toContain("new version of the file");
    expect(prompt).toContain("`app.ts`: 10-14");

    // The session is created in the worktree with the review agent. Its permission rules come from
    // the guard policy for that agent, which is the host runtime's job (see guard.test.ts).
    expect(fakes.created[0]).toMatchObject({ agent: "gh-review", directory: "/tmp/ghw-test-worktrees/job-1" });
    expect(fakes.created[0]!.metadata).toMatchObject({ source: "github-webhook", kind: "review", headSha: HEAD_SHA });

    expect(fakes.githubCalls.some((call) => call.method === "POST")).toBe(false);
    expect(fakes.workspacesRemoved).toEqual(["/tmp/ghw-test-worktrees/job-1"]);

    const events = listJobEvents(db, "job-1").map((event) => event.kind);
    expect(events).toContain("guard-active");
    expect(events).toContain("dry-run-publish");
    db.close();
  });

  test("publishes one COMMENT review with the locatable comments and degrades the rest", async () => {
    const fakes = makeFakes({ text: VALID_TEXT });
    const { outcome, db } = await runJob(makeConfig({ dryRun: false }));

    expect(outcome).toMatchObject({ status: "succeeded", reason: "published" });
    const posts = fakes.githubCalls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(1);

    const body = posts[0]!.body as Record<string, any>;
    expect(body.event).toBe("COMMENT");
    expect(body.commit_id).toBe(HEAD_SHA);
    expect(body.comments).toHaveLength(1);
    expect(body.comments[0]).toMatchObject({ path: "app.ts", line: 11, side: "RIGHT" });
    expect(body.body).toContain("<!-- ghw:review:abc123 -->");
    expect(body.body).toContain("成本 $0.0123（4567 tokens）");
    expect(body.body).toContain("无法定位到 diff 行");
    expect(body.body).toContain("这行不在 diff 内");
    expect(body.body).not.toContain("低于阈值");
    const stored = getJob(db, "job-1")!;
    expect(stored).toMatchObject({ status: "succeeded", reason: "published", sessionId: "ses_test_1" });
    db.close();
  });

  test("skips a pull request that already carries our review marker", async () => {
    makeFakes({ text: VALID_TEXT, reviews: [{ id: 1, state: "COMMENTED", body: `x\n<!-- ghw:review:${HEAD_SHA} -->`, user: { login: "devcxl" }, commit_id: HEAD_SHA }] });
    const { outcome, db } = await runJob(makeConfig({ dryRun: false }));
    expect(outcome).toMatchObject({ status: "skipped", reason: "already-reviewed" });
    db.close();
  });

  test("fails closed when the guard hooks are not active and never prompts", async () => {
    const fakes = makeFakes({ text: VALID_TEXT, guardActive: false });
    const { outcome, db } = await runJob(makeConfig());
    expect(outcome).toMatchObject({ status: "failed", reason: "guard-not-active" });
    expect(fakes.prompts).toHaveLength(0);
    db.close();
  });

  test("recovers with one corrective prompt after an invalid answer", async () => {
    const fakes = makeFakes({ text: ["no json here", VALID_TEXT] });
    const { outcome, db } = await runJob(makeConfig());
    expect(outcome).toMatchObject({ status: "skipped", reason: "dry-run" });
    expect(fakes.prompts).toHaveLength(2);
    expect(fakes.prompts[1]!.text).toContain("did not contain a JSON block");
    db.close();
  });

  test("gives up after a second invalid answer", async () => {
    makeFakes({ text: ["nope", "still nope"] });
    const { outcome, db } = await runJob(makeConfig());
    expect(outcome).toMatchObject({ status: "failed", reason: "invalid-output" });
    db.close();
  });

  test("applies the size gate from freshly fetched pull request data", async () => {
    makeFakes({ text: VALID_TEXT, pr: { changed_files: 500 } });
    const { outcome, db } = await runJob(makeConfig());
    expect(outcome).toMatchObject({ status: "skipped", reason: "too-many-files:500" });
    db.close();
  });

  test("stops a review that costs more than one job may, and explains it on the pull request", async () => {
    const fakes = makeFakes({ text: VALID_TEXT, costUsd: 0.5, waitMs: 200 });
    const { outcome, db } = await runJob(makeConfig({ dryRun: false, perJobUsd: 0.01 }));

    expect(outcome).toMatchObject({ status: "expired", reason: "budget" });
    expect(fakes.interrupts).toEqual(["ses_test_1"]);
    const comments = fakes.githubCalls.filter((call) => call.method === "POST" && call.url.includes("/issues/7/comments"));
    expect(comments).toHaveLength(1);
    const notice = comments[0]!.body as { body?: string };
    expect(String(notice.body)).toContain("单任务上限");
    expect(String(notice.body)).toContain("<!-- ghw:job-1 -->");
    expect(listJobEvents(db, "job-1").map((event) => event.kind)).toContain("budget-notice");
    db.close();
  });

  test("does not start a review once today's spend reached the daily ceiling", async () => {
    const fakes = makeFakes({ text: VALID_TEXT });
    const db = openDatabase(tempDbPath());
    // Pretend an earlier job of today already spent the whole allowance.
    recordBudgetUsage(db, { day: budgetDay(Date.now()), kind: "review", tokens: 10, usd: 5 });
    const { outcome } = await runJobWithDatabase(db, makeConfig({ dryRun: false, dailyUsd: 5 }));

    expect(outcome).toMatchObject({ status: "expired", reason: "daily-cap" });
    expect(fakes.created).toHaveLength(0);
    const comments = fakes.githubCalls.filter((call) => call.method === "POST" && call.url.includes("/issues/7/comments"));
    expect(comments).toHaveLength(1);
    expect(String((comments[0]!.body as { body?: string }).body)).toContain("日上限");
    db.close();
  });

  test("skips a closed or draft pull request", async () => {
    makeFakes({ text: VALID_TEXT, pr: { state: "closed" } });
    expect((await runJob(makeConfig())).outcome).toMatchObject({ status: "skipped", reason: "pull-request-closed" });

    makeFakes({ text: VALID_TEXT, pr: { draft: true } });
    expect((await runJob(makeConfig())).outcome).toMatchObject({ status: "skipped", reason: "draft" });
  });
});
