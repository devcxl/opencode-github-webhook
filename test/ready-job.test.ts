import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { validateConfig, type Config } from "../src/core/config.ts";
import { budgetDay, recordBudgetUsage } from "../src/core/store/budget.ts";
import { createGitHubClient } from "../src/core/github/client.ts";
import { createWriteQueue } from "../src/core/github/writeQueue.ts";
import { createReadyHandler, type ReadyJobDeps } from "../src/core/jobs/ready.ts";
import { buildReplyComment, type Publisher } from "../src/core/jobs/publish.ts";
import type { JobHandler, JobOutcome } from "../src/core/jobs/types.ts";
import { createLogger } from "../src/core/log.ts";
import type { WorkResult } from "../src/core/output/schema.ts";
import { issueBodyHash } from "../src/core/router/route.ts";
import type { BotSessionRuntime, CreateSessionInput, WaitOptions } from "../src/core/session/runtime.ts";
import { listJobEvents, openDatabase } from "../src/core/store/db.ts";
import { upsertIssueState } from "../src/core/store/issueState.ts";
import { handleDelivery } from "../src/core/store/jobs.ts";
import type { BaseWorkspace } from "../src/core/workspace/provision.ts";
import { createWorkerLoop } from "../src/host/loop.ts";
import { runGitOrThrow } from "../src/core/workspace/git.ts";
import { provisionBaseWorkspace } from "../src/core/workspace/provision.ts";
import { makeGitFixture, tempDbPath } from "./helpers.ts";

const REPO = "devcxl/xxxxxxxx";
const ISSUE = 11;
const TITLE = "dryRun 配置怎么生效？";
const BODY = "文档里写着默认 dryRun=true，但我不确定改完配置需不需要重启？";
const HASH = issueBodyHash(TITLE, BODY);

const logger = createLogger({ level: "error", write: () => {} });

interface State {
  calls: { method: string; url: string; body: any }[];
  texts: string[];
  sessions: CreateSessionInput[];
  prompts: string[];
  permission: "admin" | "write" | "read" | "none" | 404;
  guardActive: boolean;
  costUsd: number;
  waitMs: number;
  removed: string[];
  provisioned: string[];
  published: string[];
  tests: string[];
  lastMessageId: string | null;
  counter: number;
  issueLabels: string[];
  comments: { id: number; body: string }[];
}

let state: State;

function reset(options: {
  text: string | string[];
  permission?: "admin" | "write" | "read" | "none" | 404;
  guardActive?: boolean;
  comments?: { id: number; body: string }[];
  costUsd?: number;
  waitMs?: number;
}) {
  state = {
    calls: [],
    texts: Array.isArray(options.text) ? [...options.text] : [options.text],
    sessions: [],
    prompts: [],
    permission: options.permission ?? "admin",
    guardActive: options.guardActive ?? true,
    costUsd: options.costUsd ?? 0.002,
    waitMs: options.waitMs ?? 0,
    removed: [],
    provisioned: [],
    published: [],
    tests: [],
    lastMessageId: null,
    counter: 0,
    issueLabels: ["ready"],
    comments: options.comments ?? [],
  };
}

/** Real publishing by default: the dry-run case asks for it explicitly. */
function makeConfig(overrides: Record<string, unknown> = {}, limits: Record<string, unknown> = {}): Config {
  return validateConfig({
    dryRun: false,
    limits: { triageTimeoutMs: 1000, ...limits },
    repos: { [REPO]: { baseBranch: "main", ...overrides } },
  });
}

/** Publishing is exercised in publish.test.ts; here we only need to see that it is asked to act. */
function makePublisher(): Publisher {
  return {
    async acknowledge() {
      state.published.push("ack");
      return true;
    },
    async notice() {
      state.published.push("notice");
      return true;
    },
    async publish() {
      state.published.push("publish");
      return { outcome: "published", prNumber: 7, prUrl: "https://github.com/x/y/pull/7" };
    },
  };
}

function makeGithub() {
  return createGitHubClient({
    apiBase: "https://api.github.com",
    token: "fake",
    logger,
    sleep: async () => {},
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";
      const href = String(url);
      const path = href.split("?")[0]!;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      state.calls.push({ method, url: href, body });

      if (method === "GET" && /\/issues\/\d+$/.test(path)) {
        return Response.json({
          number: ISSUE,
          title: TITLE,
          body: BODY,
          state: "open",
          locked: false,
          user: { login: "reporter" },
          author_association: "NONE",
          labels: state.issueLabels.map((name) => ({ name })),
          comments: 0,
        });
      }
      if (method === "GET" && path.endsWith(`/repos/${REPO}`)) {
        return Response.json({ default_branch: "main", private: true });
      }
      if (method === "GET" && path.includes("/collaborators/")) {
        if (state.permission === 404) return Response.json({ message: "Not Found" }, { status: 404 });
        return Response.json({ permission: state.permission, user: { login: "maintainer" } });
      }
      if (method === "GET" && /\/issues\/\d+\/comments$/.test(path)) return Response.json(state.comments);
      if (method === "POST" && /\/issues\/\d+\/comments$/.test(path)) {
        state.comments.push({ id: 900 + state.comments.length, body: String(body?.body) });
        return Response.json({ id: 900, html_url: "https://github.com/x/y/issues/11#issuecomment-900" });
      }
      throw new Error(`unexpected request ${method} ${href}`);
    },
  });
}

function makeRuntime(): BotSessionRuntime {
  return {
    async createSession(input) {
      state.sessions.push(input);
      return { id: `ses_${state.sessions.length}` };
    },
    async ensureLocationActive() {
      return state.guardActive;
    },
    async prompt(_sessionID, text) {
      state.prompts.push(text);
    },
    async wait(_sessionID, options: WaitOptions) {
      void options;
      // A real session takes time; the budget poller needs a window to observe it.
      if (state.waitMs > 0) await new Promise((resolve) => setTimeout(resolve, state.waitMs));
      return "idle";
    },
    async interrupt() {},
    lastAssistantMessageId() {
      return state.lastMessageId;
    },
    async waitForAssistantText() {
      state.lastMessageId = `msg_${++state.counter}`;
      return state.texts.shift() ?? "";
    },
    async cost() {
      return { usd: state.costUsd, tokens: 123 };
    },
    forget() {},
  };
}

function replyText(overrides: Partial<WorkResult> = {}): string {
  return [
    "```json",
    JSON.stringify({
      outcome: "answered",
      branch: null,
      summary: "answered from the docs",
      answer: "dryRun 是配置文件里的键，改完需要重启 opencode 才会生效。",
      blockers: [],
      ...overrides,
    }),
    "```",
  ].join("\n");
}

function classificationText(intent: string): string {
  return ["```json", JSON.stringify({ intent, confidence: 0.9, labels: [], comment: null }), "```"].join("\n");
}

async function runReady(
  config: Config,
  options: {
    actor?: string;
    seedIntent?: string;
    payload?: Record<string, unknown>;
    seedSpendUsd?: number;
    /** Use the real worktree provisioner against a git fixture. */
    provisionBase?: ReadyJobDeps["provisionBase"];
  } = {},
): Promise<{ outcome: JobOutcome; db: ReturnType<typeof openDatabase> }> {
  const db = openDatabase(tempDbPath());
  if (options.seedSpendUsd) {
    recordBudgetUsage(db, { day: budgetDay(Date.now()), kind: "ready", tokens: 10, usd: options.seedSpendUsd });
  }
  if (options.seedIntent) {
    upsertIssueState(db, { repo: REPO, number: ISSUE, intent: options.seedIntent, confidence: 0.9, bodyHash: HASH });
  }
  handleDelivery(db, {
    deliveryId: "ready-1",
    event: "issues",
    action: "labeled",
    repo: REPO,
    hookId: null,
    sender: options.actor ?? "maintainer",
    payload: JSON.stringify({
      action: "labeled",
      label: { name: "ready" },
      sender: { login: options.actor ?? "maintainer", type: "User" },
      repository: { full_name: REPO },
      issue: { number: ISSUE, title: TITLE, body: BODY },
      ...options.payload,
    }),
    queueMax: 10,
    kind: "ready",
    dedupeKey: `ready:${REPO}#${ISSUE}@${HASH}`,
    targetNumber: ISSUE,
    headSha: null,
  });

  const handler = createReadyHandler({
    config,
    github: makeGithub(),
    writes: createWriteQueue({ minIntervalMs: 0, logger, sleep: async () => {}, now: () => 0 }),
    runtime: makeRuntime(),
    scratchDir: async ({ repo }) => `/tmp/ghw-test-scratch/${repo.replace("/", "__")}`,
    provisionBase: options.provisionBase ?? (async ({ repo, baseRef, jobId, createBranch }) => {
      const path = `/tmp/ghw-test-worktrees/${repo.replace("/", "__")}/${jobId}`;
      state.provisioned.push(`${path}@${baseRef}${createBranch ? `#${createBranch}` : ""}`);
      return {
        path,
        sourceRepo: "/tmp/ghw-test-repo",
        baseSha: "base0000000",
        branch: createBranch ?? null,
      } satisfies BaseWorkspace;
    }),
    runTests: async ({ command, cwd }) => {
      state.tests.push(`${command}@${cwd}`);
      return { command, exitCode: 0, durationMs: 5, outputTail: "ok", timedOut: false };
    },
    publisher: makePublisher(),
    removeWorkspace: async (workspace) => {
      state.removed.push(workspace.path);
    },
  });

  let captured: JobOutcome | null = null;
  const wrapped: JobHandler = async (job, context) => {
    captured = await handler(job, context);
    return captured;
  };
  const loop = createWorkerLoop({ config, db, logger, handlers: { ready: wrapped } });
  await loop.runOnce();
  if (!captured) throw new Error("the ready handler did not run");
  return { outcome: captured, db };
}

describe("ready job: reply path", () => {
  test("answers a question with exactly one comment and no branch", async () => {
    reset({ text: replyText() });
    const { outcome, db } = await runReady(makeConfig(), { seedIntent: "question" });

    expect(outcome).toMatchObject({ status: "succeeded", reason: "answered" });
    const posts = state.calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.body).toContain("dryRun 是配置文件里的键");
    expect(posts[0]!.body.body).toContain("<!-- ghw:ready-1 -->");
    expect(posts[0]!.body.body).toContain("123 tokens");

    // The reply session runs in the read-only checkout, with read-only permissions.
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]).toMatchObject({
      agent: "gh-implement",
      directory: `/tmp/ghw-test-worktrees/devcxl__xxxxxxxx/ready-1`,
    });
    expect(state.sessions[0]!.permissions?.some((rule) => rule.action === "edit" && rule.effect === "deny")).toBe(true);
    expect(state.provisioned).toEqual([`/tmp/ghw-test-worktrees/devcxl__xxxxxxxx/ready-1@main`]);
    expect(state.removed).toEqual([`/tmp/ghw-test-worktrees/devcxl__xxxxxxxx/ready-1`]);

    const events = listJobEvents(db, "ready-1").map((event) => event.kind);
    // One classification, one report of it: a duplicated event means the flow ran twice.
    expect(events.filter((kind) => kind === "intent")).toHaveLength(1);
    expect(events.filter((kind) => kind === "session-created")).toHaveLength(1);
    expect(events).toContain("authorized");
    expect(events).toContain("intent");
    expect(events).toContain("comment-posted");
    db.close();
  });

  test("classifies first when the intent is unknown, then answers", async () => {
    reset({ text: [classificationText("question"), replyText()] });
    const { outcome, db } = await runReady(makeConfig());

    expect(outcome).toMatchObject({ status: "succeeded" });
    expect(state.sessions).toHaveLength(2);
    expect(state.sessions[0]).toMatchObject({ agent: "gh-triage", directory: "/tmp/ghw-test-scratch/devcxl__xxxxxxxx" });
    expect(state.sessions[1]!.title).toContain("Answer issue #11");
    db.close();
  });

  test("reuses a stored classification, so the model is asked once", async () => {
    reset({ text: replyText() });
    await runReady(makeConfig(), { seedIntent: "question" });

    expect(state.sessions).toHaveLength(1); // only the reply session
    expect(state.sessions[0]!.title).toContain("Answer issue #11");
  });

  test("posts nothing twice when our marker is already on the issue", async () => {
    reset({ text: replyText(), comments: [{ id: 1, body: "earlier\n<!-- ghw:ready-1 -->" }] });
    const { outcome } = await runReady(makeConfig(), { seedIntent: "question" });

    expect(outcome).toMatchObject({ status: "succeeded", reason: "already-answered" });
    expect(state.calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });

  test("dry run logs the reply and writes nothing", async () => {
    reset({ text: replyText() });
    const { outcome, db } = await runReady(validateConfig({ dryRun: true, limits: { triageTimeoutMs: 1000 }, repos: { [REPO]: { baseBranch: "main" } } }), {
      seedIntent: "question",
    });

    expect(outcome).toMatchObject({ status: "skipped", reason: "dry-run" });
    expect(state.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    const events = listJobEvents(db, "ready-1").map((event) => event.detail ?? "");
    expect(events.some((detail) => detail.includes("answered"))).toBe(true);
    db.close();
  });

  test("needs_info asks for what is missing instead of answering", async () => {
    reset({ text: replyText({ outcome: "needs_info", answer: null, summary: "缺少环境信息", blockers: ["opencode 版本", "复现步骤"] }) });
    const { outcome } = await runReady(makeConfig(), { seedIntent: "question" });

    expect(outcome).toMatchObject({ status: "succeeded" });
    const post = state.calls.find((call) => call.method === "POST")!;
    expect(post.body.body).toContain("还需要补充信息");
    expect(post.body.body).toContain("- opencode 版本");
    expect(post.body.body).toContain("- 复现步骤");
  });

  test("accepts null where the contract expects a list", async () => {
    // Observed live: the model wrote "blockers": null for an answered reply.
    reset({ text: replyText({ blockers: null as never }) });
    const { outcome } = await runReady(makeConfig(), { seedIntent: "question" });
    expect(outcome).toMatchObject({ status: "succeeded", reason: "answered" });
  });

  test("uses the repository default branch when none is configured", async () => {
    reset({ text: replyText() });
    await runReady(makeConfig({ baseBranch: undefined }), { seedIntent: "question" });
    expect(state.calls.some((call) => call.url.endsWith(`/repos/${REPO}`))).toBe(true);
    expect(state.provisioned[0]).toContain("@main");
  });
});

describe("ready job: budget ceilings", () => {
  test("stops a reply that costs more than one job may, and explains it on the issue", async () => {
    reset({ text: replyText(), costUsd: 0.5, waitMs: 200 });
    const { outcome, db } = await runReady(makeConfig({}, { perJobUsd: 0.01 }), { seedIntent: "question" });

    expect(outcome).toMatchObject({ status: "expired", reason: "budget" });
    const posts = state.calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(1); // the notice, and nothing else
    expect(String(posts[0]!.body.body)).toContain("单任务上限");
    expect(String(posts[0]!.body.body)).toContain("<!-- ghw:ready-1 -->");
    const events = listJobEvents(db, "ready-1").map((event) => event.kind);
    expect(events).toContain("budget-exceeded");
    expect(events).toContain("budget-notice");
    db.close();
  });

  test("refuses to start once today's spending reached the ceiling", async () => {
    reset({ text: replyText() });
    const { outcome, db } = await runReady(makeConfig({}, { dailyUsd: 5 }), {
      seedIntent: "question",
      seedSpendUsd: 5,
    });

    expect(outcome).toMatchObject({ status: "expired", reason: "daily-cap" });
    expect(state.sessions).toHaveLength(0); // not even the classification session
    expect(state.provisioned).toEqual([]);
    const posts = state.calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(1);
    expect(String(posts[0]!.body.body)).toContain("日上限");
    db.close();
  });
});

describe("ready job: authorisation and routing of non-questions", () => {
  test("an actor without write access causes no session at all", async () => {
    reset({ text: replyText(), permission: "read" });
    const { outcome, db } = await runReady(makeConfig(), { actor: "random-person", seedIntent: "question" });

    expect(outcome).toMatchObject({ status: "skipped", reason: "actor-not-authorized:random-person:read" });
    expect(state.sessions).toHaveLength(0);
    expect(state.prompts).toHaveLength(0);
    expect(state.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    expect(state.provisioned).toEqual([]);
    db.close();
  });

  test("a non-collaborator (404) is treated as having no permission", async () => {
    reset({ text: replyText(), permission: 404 });
    const { outcome } = await runReady(makeConfig(), { actor: "outsider", seedIntent: "question" });
    expect(outcome).toMatchObject({ status: "skipped", reason: "actor-not-authorized:outsider:none" });
  });

  test("an allowlisted actor skips the permission query entirely", async () => {
    reset({ text: replyText() });
    const config = makeConfig({ ready: { allowedUsers: ["release-bot"] } });
    const { outcome } = await runReady(config, { actor: "release-bot", seedIntent: "question" });

    expect(outcome).toMatchObject({ status: "succeeded" });
    expect(state.calls.some((call) => call.url.includes("/collaborators/"))).toBe(false);
  });

  test("a feature request takes the implement path, not the reply path", async () => {
    const fixture = await makeGitFixture();
    reset({ text: replyText({ outcome: "needs_info", branch: null, blockers: ["哪个版本？"] }) });
    const { outcome } = await runReady(makeConfig(), {
      seedIntent: "feature",
      provisionBase: ({ repo, baseRef, jobId, createBranch }) =>
        provisionBaseWorkspace({
          repo,
          baseRef,
          jobId,
          ...(createBranch ? { createBranch } : {}),
          localPath: fixture.clone,
          remoteUrl: `file://${fixture.remote}`,
          token: "unused",
          worktreesRoot: join(fixture.root, "worktrees"),
          logger,
        }),
    });

    expect(outcome).toMatchObject({ status: "succeeded", reason: "needs_info" });
    // The implement path really provisioned our branch inside the fixture repository.
    const branch = (
      await runGitOrThrow(["rev-parse", "--verify", "gh-bot/issue-11"], { cwd: fixture.clone })
    ).stdout.trim();
    expect(branch).toMatch(/^[0-9a-f]{40}$/);
    expect(state.sessions.at(-1)?.metadata.kind).toBe("ready-implement");
    expect(state.sessions.at(-1)?.agent).toBe("gh-implement");
  });

  test("disabling the implement branch says so", async () => {
    reset({ text: replyText() });
    const { outcome } = await runReady(makeConfig({ ready: { implement: { enabled: false } } }), { seedIntent: "feature" });
    expect(outcome).toMatchObject({ status: "skipped", reason: "implement-disabled" });
  });
});

describe("reply comment body", () => {
  test("refused explains instead of answering", () => {
    const body = buildReplyComment({ outcome: "refused", branch: null, summary: "超出范围", answer: null, blockers: [] });
    expect(body).toContain("未处理");
    expect(body).toContain("超出范围");
  });

  test("answered falls back to the summary when no answer was given", () => {
    const body = buildReplyComment({ outcome: "answered", branch: null, summary: "见上方", answer: null, blockers: [] });
    expect(body).toContain("见上方");
  });
});
