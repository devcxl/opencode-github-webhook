import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { validateConfig, type Config } from "../src/core/config.ts";
import { createGitHubClient } from "../src/core/github/client.ts";
import { createWriteQueue } from "../src/core/github/writeQueue.ts";
import { implementBranchName, runImplement } from "../src/core/jobs/implement.ts";
import type { JobOutcome } from "../src/core/jobs/types.ts";
import { createLogger } from "../src/core/log.ts";
import type { WorkResult } from "../src/core/output/schema.ts";
import type { BotSessionRuntime, CreateSessionInput, WaitOptions } from "../src/core/session/runtime.ts";
import { appendJobEvent, listJobEvents, openDatabase } from "../src/core/store/db.ts";
import { handleDelivery } from "../src/core/store/jobs.ts";
import { runGitOrThrow } from "../src/core/workspace/git.ts";
import { provisionBaseWorkspace, removeWorkspace } from "../src/core/workspace/provision.ts";
import { runTestCommand, scrubbedEnvironment } from "../src/core/workspace/test-run.ts";
import { makeGitFixture, tempDir } from "./helpers.ts";

const REPO = "devcxl/xxxxxxxx";
const ISSUE = 3;
const logger = createLogger({ level: "error", write: () => {} });

interface State {
  calls: { method: string; url: string }[];
  sessions: CreateSessionInput[];
  prompts: string[];
  agentScript: (directory: string) => Promise<void>;
  texts: string[];
  output: string;
  exitCode: number;
  lastMessageId: string | null;
  counter: number;
}

let state: State;

function reset(options: { text: string | string[]; script?: (directory: string) => Promise<void>; exitCode?: number }) {
  state = {
    calls: [],
    sessions: [],
    prompts: [],
    agentScript: options.script ?? (async () => {}),
    texts: Array.isArray(options.text) ? [...options.text] : [options.text],
    output: "",
    exitCode: options.exitCode ?? 0,
    lastMessageId: null,
    counter: 0,
  };
}

function makeRuntime(): BotSessionRuntime {
  return {
    async createSession(input) {
      state.sessions.push(input);
      return { id: `ses_${state.sessions.length}` };
    },
    async ensureLocationActive() {
      return true;
    },
    async prompt(_sessionID, text) {
      state.prompts.push(text);
    },
    async wait(_sessionID, options: WaitOptions) {
      void options;
      return "idle";
    },
    async interrupt() {},
    lastAssistantMessageId() {
      return state.lastMessageId;
    },
    async waitForAssistantText() {
      state.lastMessageId = `msg_${++state.counter}`;
      // The "agent" acts on the working directory before it answers, like a real session would.
      const directory = state.sessions[state.sessions.length - 1]?.directory;
      if (directory) await state.agentScript(directory);
      return state.texts.shift() ?? "";
    },
    async cost() {
      return { usd: 0, tokens: 1000 };
    },
    forget() {},
  };
}

function makeConfig(options: { testCommand?: string; dryRun?: boolean } = {}): Config {
  return validateConfig({
    dryRun: options.dryRun ?? true,
    limits: { implementTimeoutMs: 1000 },
    repos: {
      [REPO]: {
        baseBranch: "main",
        ...(options.testCommand ? { testCommand: options.testCommand } : {}),
        ready: { label: "ready" },
      },
    },
  });
}

function agentText(overrides: Partial<WorkResult> = {}): string {
  return [
    "```json",
    JSON.stringify({
      outcome: "implemented",
      branch: implementBranchName(ISSUE),
      summary: "added a guard clause",
      answer: null,
      blockers: [],
      ...overrides,
    }),
    "```",
  ].join("\n");
}

/** Write a file inside the session's directory and commit it, the way a working agent would. */
function writeAndCommit(file: string, content: string, message = "Fix #3: guard clause") {
  return async (directory: string) => {
    await runGitOrThrow(["config", "user.email", "agent@example.com"], { cwd: directory });
    await runGitOrThrow(["config", "user.name", "agent"], { cwd: directory });
    const { writeFile: write, mkdir } = await import("node:fs/promises");
    await mkdir(join(directory, "src"), { recursive: true });
    await write(join(directory, file), content);
    await runGitOrThrow(["add", "-A"], { cwd: directory });
    await runGitOrThrow(["commit", "-m", message], { cwd: directory });
  };
}

async function runImplementJob(
  config: Config,
  fixture: Awaited<ReturnType<typeof makeGitFixture>>,
): Promise<{ outcome: JobOutcome; db: ReturnType<typeof openDatabase>; jobId: string }> {
  const db = openDatabase(join(tempDir(), "ghw.db"));
  const jobId = "job-1";
  handleDelivery(db, {
    deliveryId: jobId,
    event: "issues",
    action: "labeled",
    repo: REPO,
    hookId: null,
    sender: "maintainer",
    payload: "{}",
    queueMax: 10,
    kind: "ready",
    dedupeKey: `ready:${REPO}#${ISSUE}@hash`,
    targetNumber: ISSUE,
    headSha: null,
  });
  const job = db.query("select * from jobs where id = ?").get(jobId) as never;

  const github = createGitHubClient({
    apiBase: "https://api.github.com",
    token: "fake",
    logger,
    sleep: async () => {},
    fetchImpl: async (url, init) => {
      state.calls.push({ method: init?.method ?? "GET", url: String(url) });
      throw new Error(`no GitHub traffic is expected from the implement path yet: ${String(url)}`);
    },
  });

  const outcome = await runImplement(
    {
      config,
      github,
      writes: createWriteQueue({ minIntervalMs: 0, logger, sleep: async () => {}, now: () => 0 }),
      runtime: makeRuntime(),
      provisionBase: ({ repo, baseRef, jobId: id, createBranch }) =>
        provisionBaseWorkspace({
          repo,
          baseRef,
          jobId: id,
          ...(createBranch ? { createBranch } : {}),
          localPath: fixture.clone,
          remoteUrl: `file://${fixture.remote}`,
          token: "unused",
          worktreesRoot: join(fixture.root, "worktrees"),
          logger,
        }),
      removeWorkspace: (workspace, cleanupLogger) => removeWorkspace(workspace, cleanupLogger),
      runTests: async ({ command, cwd }) => {
        const result = await runTestCommand({
          command,
          cwd,
          env: scrubbedEnvironment(process.env),
          timeoutMs: 30_000,
        });
        state.output = result.outputTail;
        return { ...result, exitCode: result.exitCode === 0 ? state.exitCode : result.exitCode };
      },
    },
    {
      job,
      db,
      logger,
      issue: {
        number: ISSUE,
        title: "guard clause missing",
        body: "when the input is empty it crashes",
        state: "open",
        locked: false,
        authorLogin: "reporter",
        authorAssociation: "NONE",
        labels: [],
        isPullRequest: false,
        htmlUrl: "",
        comments: 0,
      },
      baseRef: "main",
      // The real caller is ready.ts, which writes job events; without this the timeline assertions
      // below would pass vacuously.
      phase: (kind, detail) => appendJobEvent(db, jobId, kind, detail),
    },
  );
  return { outcome, db, jobId };
}

describe("implement: real worktree, real branch, real test command", () => {
  test("commits land on our branch and the configured test command decides the outcome", async () => {
    reset({ text: agentText(), script: writeAndCommit("src/fix.ts", "export const guard = true;\n") });
    const fixture = await makeGitFixture();
    const { outcome, db } = await runImplementJob(makeConfig({ testCommand: "test -f src/fix.ts" }), fixture);

    expect(outcome).toMatchObject({ status: "skipped", reason: "dry-run", branch: "gh-bot/issue-3" });
    // The branch exists in the source repository and carries the agent's commit.
    const branchCommit = await runGitOrThrow(["log", "--oneline", "main..gh-bot/issue-3"], { cwd: fixture.clone });
    expect(branchCommit.stdout).toContain("guard clause");
    // The user's working copy is untouched.
    const status = await runGitOrThrow(["status", "--porcelain"], { cwd: fixture.clone });
    expect(status.stdout.trim()).toBe("");
    expect((await runGitOrThrow(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: fixture.clone })).stdout.trim()).toBe("main");
    // Workspace cleaned up, and the branch survived it.
    expect(
      (await runGitOrThrow(["worktree", "list"], { cwd: fixture.clone })).stdout.includes("job-1"),
    ).toBe(false);
    db.close();
  });

  test("dry run prints the branch, the commit range and the real test result", async () => {
    reset({ text: agentText(), script: writeAndCommit("src/fix.ts", "export const guard = true;\n") });
    const fixture = await makeGitFixture();
    const { outcome, db } = await runImplementJob(
      makeConfig({ testCommand: "echo running tests && test -f src/fix.ts" }),
      fixture,
    );

    expect(outcome).toMatchObject({ reason: "dry-run" });
    const events = listJobEvents(db, "job-1");
    const details = events.map((event) => `${event.kind} ${event.detail ?? ""}`).join("\n");
    expect(details).toContain("on gh-bot/issue-3");
    expect(details).toContain("1 commits");
    expect(details).toContain("exit 0");
    expect(details).toContain("dry-run-publish gh-bot/issue-3: 1 commits, tests exit 0");
    db.close();
  });

  test("a red test command fails the job with its own reason, not a generic failure", async () => {
    reset({ text: agentText(), script: writeAndCommit("src/fix.ts", "export const guard = true;\n"), exitCode: 7 });
    const fixture = await makeGitFixture();
    const { outcome, db } = await runImplementJob(
      makeConfig({ dryRun: false, testCommand: "test -f src/fix.ts" }),
      fixture,
    );

    expect(outcome).toMatchObject({ status: "failed", reason: "tests-failed", branch: "gh-bot/issue-3" });
    db.close();
  });

  test("an unchanged branch is not a deliverable", async () => {
    reset({ text: agentText() }); // the agent says implemented but commits nothing
    const fixture = await makeGitFixture();
    const { outcome } = await runImplementJob(makeConfig({ dryRun: false, testCommand: "true" }), fixture);
    expect(outcome).toMatchObject({ status: "failed", reason: "no-commits" });
  });

  test("work the agent forgot to commit is rescued, not thrown away", async () => {
    reset({
      text: agentText(),
      script: async (directory) => {
        const { writeFile, mkdir } = await import("node:fs/promises");
        await mkdir(join(directory, "src"), { recursive: true });
        await writeFile(join(directory, "src/forgotten.ts"), "export const oops = 1;\n");
      },
    });
    const fixture = await makeGitFixture();
    const { outcome, db } = await runImplementJob(makeConfig({ testCommand: "test -f src/forgotten.ts" }), fixture);

    expect(outcome).toMatchObject({ reason: "dry-run" });
    const log = (await runGitOrThrow(["log", "--oneline", "main..gh-bot/issue-3"], { cwd: fixture.clone })).stdout;
    expect(log).toContain("left by the agent");
    expect(listJobEvents(db, "job-1").map((event) => event.kind)).toContain("committed-leftovers");
    db.close();
  });

  test("needs_info runs no test and publishes nothing", async () => {
    reset({ text: agentText({ outcome: "needs_info", branch: null, blockers: ["which version?"] }) });
    const fixture = await makeGitFixture();
    const { outcome, db } = await runImplementJob(makeConfig({ dryRun: false, testCommand: "echo should-not-run" }), fixture);

    expect(outcome).toMatchObject({ status: "succeeded", reason: "needs_info" });
    const details = listJobEvents(db, "job-1")
      .map((event) => `${event.kind} ${event.detail ?? ""}`)
      .join("\n");
    expect(details).toContain("no-deliverable outcome=needs_info");
    expect(details).not.toContain("echo should-not-run");
    db.close();
  });

  test("the whole path makes no GitHub call at all", async () => {
    reset({ text: agentText(), script: writeAndCommit("src/fix.ts", "export const guard = true;\n") });
    const fixture = await makeGitFixture();
    await runImplementJob(makeConfig({ testCommand: "true" }), fixture);
    expect(state.calls).toEqual([]); // the fake client throws on any request
  });
});

describe("test command environment", () => {
  test("drops the daemon's credentials before running repository code", async () => {
    const env = scrubbedEnvironment(
      { PATH: "/bin", GHW_GITHUB_TOKEN: "secret-token", GHW_WEBHOOK_SECRET: "s", GITHUB_TOKEN: "t", HOME: "/root", GHW_LLM_KEY: "k" },
      { deny: ["CUSTOM_SECRET"] },
    );
    expect(env.PATH).toBe("/bin");
    expect(env.HOME).toBe("/root");
    expect(env.GHW_GITHUB_TOKEN).toBeUndefined();
    expect(env.GHW_WEBHOOK_SECRET).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GHW_LLM_KEY).toBeUndefined();

    const dir = tempDir("ghw-env-");
    const result = await runTestCommand({
      command: "printf '%s' \"$GHW_GITHUB_TOKEN\"",
      cwd: dir,
      env: scrubbedEnvironment({ ...process.env, GHW_GITHUB_TOKEN: "must-not-leak" }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.outputTail).toBe("");
  });

  test("reports the real exit code and keeps the tail of the output", async () => {
    const dir = tempDir("ghw-test-cmd-");
    const failing = await runTestCommand({ command: "echo boom >&2; exit 3", cwd: dir, env: scrubbedEnvironment(process.env) });
    expect(failing.exitCode).toBe(3);
    expect(failing.outputTail).toContain("boom");

    const passing = await runTestCommand({ command: "echo ok", cwd: dir, env: scrubbedEnvironment(process.env) });
    expect(passing.exitCode).toBe(0);
    expect(passing.outputTail).toContain("ok");
  });

  test("a command that never returns is killed and reported as a timeout", async () => {
    const dir = tempDir("ghw-test-timeout-");
    const result = await runTestCommand({
      command: "sleep 30",
      cwd: dir,
      env: scrubbedEnvironment(process.env),
      timeoutMs: 300,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
  });
});

describe("branch inspection", () => {
  test("sees uncommitted work and the commit list", async () => {
    const fixture = await makeGitFixture();
    const { inspectWorktree } = await import("../src/core/workspace/branch.ts");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(fixture.clone, "dirty.txt"), "wip\n");
    const state_ = await inspectWorktree({ path: fixture.clone, baseSha: "HEAD" });
    expect(state_.uncommitted.join(" ")).toContain("dirty.txt");
    expect(state_.commits).toEqual([]);
    void readFile; // keep the import used on every path
  });
});
