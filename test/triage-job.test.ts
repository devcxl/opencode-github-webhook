import { describe, expect, test } from "bun:test";
import { validateConfig, type Config } from "../src/config.ts";
import { createGitHubClient } from "../src/github/client.ts";
import { createWriteQueue } from "../src/github/writeQueue.ts";
import type { JobOutcome, JobHandler } from "../src/jobs/types.ts";
import { createTriageHandler } from "../src/jobs/triage.ts";
import { issueBodyHash } from "../src/business-keys.ts";
import { createLogger } from "../src/log.ts";
import type { BotSessionRuntime, CreateSessionInput, WaitOptions } from "../src/session/runtime.ts";
import { openDatabase } from "../src/store/db.ts";
import { listJobEvents } from "../src/store/jobEvents.ts";
import { getIssueState } from "../src/store/issueState.ts";
import { handleDelivery } from "../src/store/jobs.ts";
import { createWorkerLoop } from "../src/host/loop.ts";
import { fakeWorkspace, tempDbPath } from "./helpers.ts";

const REPO = "devcxl/xxxxxxxx";
const ISSUE = 11;
// handler 会用真正分类过的 issue 内容推导 hash。
const BODY_HASH = issueBodyHash("App crashes on empty input", "Steps: press Run with no data.");
const logger = createLogger({ level: "error", write: () => {} });
let lastMessageId: string | null = null;
let messageCounter = 0;

function makeConfig(overrides: { dryRun?: boolean; triage?: Record<string, unknown> } = {}): Config {
  return validateConfig({
    dryRun: overrides.dryRun ?? true,
    limits: { triageTimeoutMs: 1000 },
    repos: {
      [REPO]: {
        triage: {
          minConfidence: 0.6,
          labels: {
            bug: { color: "d73a4a", description: "something is broken" },
            feature: { color: "0e8a16", description: "new capability" },
            question: { color: "d876e3", description: "needs an explanation" },
          },
          ...overrides.triage,
        },
      },
    },
  });
}

interface Calls {
  method: string;
  url: string;
  body: any;
}

let state: {
  calls: Calls[];
  texts: string[];
  issue: Record<string, unknown>;
  repoLabels: { name: string }[];
  comments: { id: number; body: string; user: { login: string } }[];
  prompts: string[];
  created: CreateSessionInput[];
  guardActive: boolean;
  waits: WaitOptions[];
};

function reset(options: {
  text: string | string[];
  issue?: Record<string, unknown>;
  repoLabels?: string[];
  comments?: { id: number; body: string }[];
  guardActive?: boolean;
}): void {
  lastMessageId = null;
  messageCounter = 0;
  state = {
    calls: [],
    texts: Array.isArray(options.text) ? [...options.text] : [options.text],
    issue: {
      number: ISSUE,
      title: "App crashes on empty input",
      body: "Steps: press Run with no data.",
      state: "open",
      locked: false,
      user: { login: "reporter" },
      author_association: "NONE",
      labels: [],
      comments: 0,
      ...options.issue,
    },
    repoLabels: (options.repoLabels ?? ["bug", "feature", "question", "needs-triage"]).map((name) => ({ name })),
    comments: (options.comments ?? []).map((comment) => ({ ...comment, user: { login: "devcxl" } })),
    prompts: [],
    created: [],
    guardActive: options.guardActive ?? true,
    waits: [],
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
      const path = href.split("?")[0]!; // 查询串不能干扰下面的路径匹配
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      state.calls.push({ method, url: href, body });

      const issueMatch = /\/issues\/(\d+)$/.exec(path);
      if (method === "GET" && issueMatch) {
        return Response.json({ ...state.issue, number: Number(issueMatch[1]) });
      }
      if (method === "GET" && /\/issues\/\d+\/comments$/.test(path)) return Response.json(state.comments);
      if (method === "GET" && path.endsWith(`/repos/${REPO}/labels`)) return Response.json(state.repoLabels);
      if (method === "POST" && /\/issues\/\d+\/labels$/.test(path)) {
        const names = (body?.labels ?? []) as string[];
        state.issue = { ...state.issue, labels: [...((state.issue.labels as string[]) ?? []), ...names] };
        return Response.json(names.map((name) => ({ name })));
      }
      if (method === "POST" && path.endsWith(`/repos/${REPO}/labels`)) {
        state.repoLabels.push({ name: body?.name });
        return Response.json({ name: body?.name, color: body?.color ?? null });
      }
      if (method === "POST" && /\/issues\/\d+\/comments$/.test(path)) {
        state.comments.push({ id: 900 + state.comments.length, body: String(body?.body), user: { login: "devcxl" } });
        return Response.json({ id: 900, html_url: "https://github.com/x/y/issues/11#issuecomment-900" });
      }
      throw new Error(`unexpected request ${method} ${href}`);
    },
  });
}

function makeRuntime(): BotSessionRuntime {
  return {
    async createSession(input) {
      state.created.push(input);
      return { id: "ses_triage_1" };
    },
    async ensureLocationActive() {
      return state.guardActive;
    },
    async prompt(_sessionID, text) {
      state.prompts.push(text);
    },
    async wait(_sessionID, options) {
      state.waits.push(options);
      return "idle";
    },
    async interrupt() {},
    lastAssistantMessageId() {
      return lastMessageId;
    },
    async waitForAssistantText() {
      lastMessageId = `msg_${++messageCounter}`;
      return state.texts.shift() ?? "";
    },
    async cost() {
      return { usd: 0.001, tokens: 100 };
    },
    ownsSession() {
      return true;
    },
  };
}

async function runTriage(config: Config): Promise<{ outcome: JobOutcome; db: ReturnType<typeof openDatabase> }> {
  const db = openDatabase(tempDbPath());
  handleDelivery(db, {
    deliveryId: "triage-1",
    event: "issues",
    action: "opened",
    repo: REPO,
    hookId: null,
    sender: "reporter",
    via: "http" as const,
    payload: "{}",
    queueMax: 10,
    kind: "triage",
    dedupeKey: `triage:${REPO}#${ISSUE}@${BODY_HASH}`,
    targetNumber: ISSUE,
    headSha: null,
  });

  const handler = createTriageHandler({
    config,
    github: makeGithub(),
    writes: createWriteQueue({ minIntervalMs: 0, sleep: async () => {}, now: () => 0 }),
    runtime: makeRuntime(),
    gitToken: "unused",
    publisher: {} as never,
    workspace: fakeWorkspace({
      scratch: async (repo) => `/tmp/ghw-test-scratch/${repo.replace("/", "__")}`,
    }),
  });

  let captured: JobOutcome | null = null;
  const wrapped: JobHandler = async (job, context) => {
    captured = await handler(job, context);
    return captured;
  };
  const loop = createWorkerLoop({ config, db, logger, handlers: { triage: wrapped } });
  await loop.runOnce();
  if (!captured) throw new Error("triage handler did not run");
  return { outcome: captured, db };
}

function triageText(overrides: Record<string, unknown> = {}): string {
  return [
    "```json",
    JSON.stringify({
      intent: "bug",
      confidence: 0.9,
      labels: [
        { name: "bug", confidence: 0.9 },
        { name: "made-up-label", confidence: 1 },
      ],
      comment: null,
      ...overrides,
    }),
    "```",
  ].join("\n");
}

describe("triage job", () => {
  test("dry run plans labels, persists the intent, and writes nothing", async () => {
    reset({ text: triageText() });
    const { outcome, db } = await runTriage(makeConfig({ dryRun: true }));

    expect(outcome).toMatchObject({ status: "skipped", reason: "dry-run", sessionId: "ses_triage_1" });
    expect(state.calls.some((call) => call.method === "POST")).toBe(false);
    expect(state.created[0]).toMatchObject({ agent: "gh-triage", directory: "/tmp/ghw-test-scratch/devcxl__xxxxxxxx" });

    // dry run 也会存下 intent：W3 依赖它，而 dry run 本身不发布任何东西。
    expect(getIssueState(db, REPO, ISSUE)).toMatchObject({ intent: "bug", confidence: 0.9, bodyHash: BODY_HASH });

    const events = listJobEvents(db, "triage-1").map((event) => event.detail ?? "");
    expect(events.some((detail) => detail.includes("rejected=[made-up-label]"))).toBe(true);
    db.$client.close();
  });

  test("applies only labels that are missing and inside the closed set", async () => {
    reset({ text: triageText({ labels: [{ name: "bug", confidence: 0.9 }, { name: "не-существует", confidence: 1 }] }) });
    const { outcome, db } = await runTriage(makeConfig({ dryRun: false }));

    expect(outcome).toMatchObject({ status: "succeeded" });
    const labelPosts = state.calls.filter((call) => call.method === "POST" && call.url.endsWith(`/issues/${ISSUE}/labels`));
    expect(labelPosts).toHaveLength(1);
    expect(labelPosts[0]!.body).toEqual({ labels: ["bug"] });
    // 没有创建任何 label：配置里的 label 仓库中都已经存在。
    expect(state.calls.filter((call) => call.url.endsWith(`/repos/${REPO}/labels`) && call.method === "POST")).toHaveLength(0);
    db.$client.close();
  });

  test("does not re-post a label the issue already has", async () => {
    reset({ text: triageText({ labels: [{ name: "bug", confidence: 0.9 }] }), issue: { labels: ["bug"] } });
    const { outcome, db } = await runTriage(makeConfig({ dryRun: false }));

    expect(outcome).toMatchObject({ status: "succeeded" });
    expect(state.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    db.$client.close();
  });

  test("falls back to the fallback label for a low-confidence answer", async () => {
    reset({ text: triageText({ intent: "question", confidence: 0.2, labels: [] }) });
    const { outcome, db } = await runTriage(makeConfig({ dryRun: false }));

    expect(outcome).toMatchObject({ status: "succeeded" });
    const labelPosts = state.calls.filter((call) => call.method === "POST" && call.url.endsWith(`/issues/${ISSUE}/labels`));
    expect(labelPosts[0]!.body).toEqual({ labels: ["needs-triage"] });
    expect(getIssueState(db, REPO, ISSUE)).toMatchObject({ intent: "question", confidence: 0.2 });
    db.$client.close();
  });

  test("applies nothing when the fallback label does not exist in the repository", async () => {
    reset({ text: triageText({ intent: "invalid", confidence: 0.1, labels: [] }), repoLabels: ["bug"] });
    const { outcome, db } = await runTriage(makeConfig({ dryRun: false }));
    expect(outcome).toMatchObject({ status: "succeeded" });
    expect(state.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    db.$client.close();
  });

  test("creates a missing configured label only when allowed", async () => {
    reset({ text: triageText({ labels: [{ name: "feature", confidence: 0.9 }] }), repoLabels: ["bug"] });
    const { outcome, db } = await runTriage(
      makeConfig({ dryRun: false, triage: { createMissingLabels: true } }),
    );

    expect(outcome).toMatchObject({ status: "succeeded" });
    const created = state.calls.filter((call) => call.method === "POST" && call.url.endsWith(`/repos/${REPO}/labels`));
    expect(created).toHaveLength(1);
    expect(created[0]!.body).toMatchObject({ name: "feature", color: "0e8a16" });
    const applied = state.calls.filter((call) => call.method === "POST" && call.url.endsWith(`/issues/${ISSUE}/labels`));
    expect(applied[0]!.body).toEqual({ labels: ["feature"] });
    db.$client.close();
  });

  test("drops a label that is configured but absent from the repository when creation is off", async () => {
    reset({ text: triageText({ labels: [{ name: "feature", confidence: 0.9 }] }), repoLabels: ["bug"] });
    await runTriage(makeConfig({ dryRun: false }));
    expect(state.calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });

  test("posts the clarifying comment with a marker only when enabled", async () => {
    reset({ text: triageText({ comment: "哪个版本的？" }) });
    await runTriage(makeConfig({ dryRun: false }));
    expect(state.calls.filter((call) => call.url.endsWith("/comments"))).toHaveLength(0);

    reset({ text: triageText({ comment: "哪个版本的？" }) });
    await runTriage(makeConfig({ dryRun: false, triage: { postComment: true } }));
    const posted = state.calls.filter((call) => call.method === "POST" && call.url.endsWith("/comments"));
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body.body).toContain("哪个版本的？");
    expect(posted[0]!.body.body).toContain("<!-- ghw:triage-1 -->");
  });

  test("does not post a second comment when the marker is already there", async () => {
    reset({ text: triageText({ comment: "哪个版本的？" }), comments: [{ id: 1, body: "x\n<!-- ghw:triage-1 -->" }] });
    await runTriage(makeConfig({ dryRun: false, triage: { postComment: true } }));
    expect(state.calls.filter((call) => call.method === "POST" && call.url.endsWith("/comments"))).toHaveLength(0);
  });

  test("honours the association gate against fresh data", async () => {
    reset({ text: triageText(), issue: { author_association: "NONE" } });
    const { outcome, db } = await runTriage(
      makeConfig({ dryRun: false, triage: { allowedAssociations: ["OWNER", "MEMBER", "COLLABORATOR"] } }),
    );
    expect(outcome).toMatchObject({ status: "skipped", reason: "association-not-allowed:NONE" });
    expect(state.prompts).toHaveLength(0);
    db.$client.close();
  });

  test("stops when the repository hit its daily triage cap", async () => {
    reset({ text: triageText() });
    const config = makeConfig({ dryRun: false, triage: { maxPerDay: 1 } });
    const db = openDatabase(tempDbPath());

    const enqueue = (id: string, number: number) =>
      handleDelivery(db, {
        deliveryId: id,
        event: "issues",
        action: "opened",
        repo: REPO,
        hookId: null,
        sender: "reporter",
        via: "http" as const,
        payload: "{}",
        queueMax: 10,
        kind: "triage",
        dedupeKey: `triage:${REPO}#${number}@${"a".repeat(16)}`,
        targetNumber: number,
        headSha: null,
      });
    enqueue("triage-earlier", 99);
    enqueue("triage-1", ISSUE);

    const handler = createTriageHandler({
      config,
      github: makeGithub(),
      writes: createWriteQueue({ minIntervalMs: 0, sleep: async () => {}, now: () => 0 }),
      runtime: makeRuntime(),
      gitToken: "unused",
      publisher: {} as never,
      workspace: fakeWorkspace({
        scratch: async (repo) => `/tmp/ghw-test-scratch/${repo.replace("/", "__")}`,
      }),
    });
    const loop = createWorkerLoop({ config, db, logger, handlers: { triage: handler } });

    await loop.runOnce(); // 先跑 triage-earlier
    await loop.runOnce(); // triage-1 必须被上限拦下

    const earlier = db.$client.query("select status, error from jobs where id = 'triage-earlier'").get() as {
      status: string;
      error: string | null;
    };
    const second = db.$client.query("select status, reason from jobs where id = 'triage-1'").get() as {
      status: string;
      reason: string;
    };
    expect(earlier.status).toBe("succeeded");
    expect(second).toMatchObject({ status: "skipped", reason: "daily-cap:2" });
    expect(state.prompts).toHaveLength(1); // 只有第一个 job 走到了模型
    db.$client.close();
  });

  test("skips closed, locked and pull-request issues", async () => {
    reset({ text: triageText(), issue: { state: "closed" } });
    expect((await runTriage(makeConfig())).outcome).toMatchObject({ status: "skipped", reason: "issue-closed" });

    reset({ text: triageText(), issue: { locked: true } });
    expect((await runTriage(makeConfig())).outcome).toMatchObject({ status: "skipped", reason: "locked" });

    reset({ text: triageText(), issue: { pull_request: { url: "x" } } });
    expect((await runTriage(makeConfig())).outcome).toMatchObject({ status: "skipped", reason: "issue-is-pull-request" });
  });

  test("fails closed when the guard is not active", async () => {
    reset({ text: triageText(), guardActive: false });
    const { outcome } = await runTriage(makeConfig());
    expect(outcome).toMatchObject({ status: "failed", reason: "guard-not-active" });
    expect(state.prompts).toHaveLength(0);
  });
});
