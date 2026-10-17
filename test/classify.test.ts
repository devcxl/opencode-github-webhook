import { describe, expect, test } from "bun:test";
import {
  classifyIssue,
  selectLabels,
  storedClassification,
  type ClassifyDeps,
  type IssueFacts,
} from "../src/core/jobs/classify.ts";
import { ContractSessionError } from "../src/core/jobs/session-run.ts";
import { createLogger } from "../src/core/log.ts";
import { issueBodyHash } from "../src/core/business-keys.ts";
import type { BotSessionRuntime, CreateSessionInput, WaitOptions } from "../src/core/session/runtime.ts";
import { listJobEvents, openDatabase } from "../src/core/store/db.ts";
import { getIssueState } from "../src/core/store/issueState.ts";
import { tempDbPath } from "./helpers.ts";

const logger = createLogger({ level: "error", write: () => {} });

const FACTS: IssueFacts = {
  repo: "devcxl/xxxxxxxx",
  number: 11,
  title: "App crashes on empty input",
  body: "Steps: press Run with no data.",
  author: "reporter",
  authorAssociation: "NONE",
  commentCount: 0,
  currentLabels: [],
};

const HASH = issueBodyHash(FACTS.title, FACTS.body);

interface State {
  texts: string[];
  created: CreateSessionInput[];
  prompts: string[];
  interrupts: string[];
  guardActive: boolean;
  waitResults: ("idle" | "timeout")[];
  lastMessageId: string | null;
  messageCounter: number;
}

let state: State;

function reset(options: { text: string | string[]; guardActive?: boolean; waitResults?: ("idle" | "timeout")[] }) {
  state = {
    texts: Array.isArray(options.text) ? [...options.text] : [options.text],
    created: [],
    prompts: [],
    interrupts: [],
    guardActive: options.guardActive ?? true,
    waitResults: options.waitResults ?? [],
    lastMessageId: null,
    messageCounter: 0,
  };
}

function makeRuntime(): BotSessionRuntime {
  return {
    async createSession(input) {
      state.created.push(input);
      return { id: "ses_classify_1" };
    },
    async ensureLocationActive() {
      return state.guardActive;
    },
    async prompt(_sessionID, text) {
      state.prompts.push(text);
    },
    async wait(_sessionID, options: WaitOptions) {
      void options;
      return state.waitResults.shift() ?? "idle";
    },
    async interrupt(sessionID) {
      state.interrupts.push(sessionID);
    },
    lastAssistantMessageId() {
      return state.lastMessageId;
    },
    async waitForAssistantText() {
      state.lastMessageId = `msg_${++state.messageCounter}`;
      return state.texts.shift() ?? "";
    },
    async cost() {
      return { usd: 0.001, tokens: 10 };
    },
    ownsSession() {
      return true;
    },
    forget() {},
  };
}

function deps(overrides: Partial<ClassifyDeps> = {}): ClassifyDeps {
  return { runtime: makeRuntime(), logger, agent: "gh-triage", timeoutMs: 1000, ...overrides };
}

function classificationText(overrides: Record<string, unknown> = {}): string {
  return [
    "```json",
    JSON.stringify({
      intent: "bug",
      confidence: 0.9,
      labels: [
        { name: "bug", confidence: 0.9 },
        { name: "invented", confidence: 1 },
        { name: "feature", confidence: 0.2 },
      ],
      comment: null,
      ...overrides,
    }),
    "```",
  ].join("\n");
}

async function run(database: ReturnType<typeof openDatabase>, overrides: Record<string, unknown> = {}) {
  return await classifyIssue(deps(), {
    db: database,
    jobId: "job-1",
    facts: FACTS,
    bodyHash: HASH,
    directory: "/tmp/ghw-test-scratch/devcxl__xxxxxxxx",
    allowedLabels: [{ name: "bug" }, { name: "feature" }],
    minConfidence: 0.6,
    ...overrides,
  });
}

describe("classifyIssue", () => {
  test("returns the classification and persists intent, confidence and content hash", async () => {
    reset({ text: classificationText() });
    const db = openDatabase(tempDbPath());

    const result = await run(db);

    expect(result).toMatchObject({ intent: "bug", confidence: 0.9, reused: false, sessionId: "ses_classify_1" });
    expect(result.acceptedLabels).toEqual(["bug"]);
    expect(result.rejectedLabels).toEqual(["invented", "feature"]);
    expect(getIssueState(db, FACTS.repo, FACTS.number)).toMatchObject({
      intent: "bug",
      confidence: 0.9,
      bodyHash: HASH,
    });
    expect(listJobEvents(db, "job-1").map((event) => event.kind)).toEqual([
      "session-created",
      "guard-active",
      "prompted",
      "idle",
      "classified",
    ]);
    db.close();
  });

  test("asks exactly once more when the answer does not match the contract", async () => {
    reset({ text: ["no json here", classificationText({ intent: "question" })] });
    const db = openDatabase(tempDbPath());

    const result = await run(db);

    expect(result.intent).toBe("question");
    expect(state.prompts).toHaveLength(2);
    expect(state.prompts[1]).toContain("did not contain a JSON block");
    db.close();
  });

  test("gives up after a second invalid answer and says why", async () => {
    reset({ text: ["nope", "still nope"] });
    const db = openDatabase(tempDbPath());

    const failure = await run(db).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ContractSessionError);
    expect(failure).toMatchObject({ status: "failed", reason: "invalid-output", sessionId: "ses_classify_1" });
    // Nothing was persisted for an unusable answer.
    expect(getIssueState(db, FACTS.repo, FACTS.number)).toBeNull();
    db.close();
  });

  test("maps a timeout to a retryable failure and interrupts the session", async () => {
    reset({ text: classificationText(), waitResults: ["timeout"] });
    const db = openDatabase(tempDbPath());

    const failure = await run(db).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: "expired", reason: "session-timeout" });
    expect(state.interrupts).toEqual(["ses_classify_1"]);
    db.close();
  });

  test("distinguishes a timeout during the corrective round", async () => {
    reset({ text: ["no json"], waitResults: ["idle", "timeout"] });
    const db = openDatabase(tempDbPath());

    const failure = await run(db).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: "expired", reason: "session-timeout-retry" });
    db.close();
  });

  test("fails closed without prompting when the guard is not active", async () => {
    reset({ text: classificationText(), guardActive: false });
    const db = openDatabase(tempDbPath());

    const failure = await run(db).catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: "failed", reason: "guard-not-active" });
    expect(state.prompts).toHaveLength(0);
    db.close();
  });

  test("reuses a fresh classification instead of paying for another session", async () => {
    reset({ text: classificationText() });
    const db = openDatabase(tempDbPath());
    await run(db); // first run persists
    const sessionsAfterFirst = state.created.length;

    const reused = await run(db, { reuse: true });

    expect(reused).toMatchObject({ intent: "bug", confidence: 0.9, reused: true });
    expect(reused.sessionId).toBeUndefined();
    expect(state.created).toHaveLength(sessionsAfterFirst); // no second session
    db.close();
  });

  test("ignores a stored classification that is too old", async () => {
    reset({ text: classificationText() });
    const db = openDatabase(tempDbPath());
    await run(db);

    expect(storedClassification(db, { repo: FACTS.repo, number: FACTS.number, bodyHash: HASH })).toMatchObject({
      intent: "bug",
    });
    expect(
      storedClassification(db, { repo: FACTS.repo, number: FACTS.number, bodyHash: HASH, maxAgeMs: -1 }),
    ).toBeNull();
    db.close();
  });

  test("does not reuse a classification once the issue content changed", async () => {
    reset({ text: [classificationText(), classificationText({ intent: "question" })] });
    const db = openDatabase(tempDbPath());
    await run(db); // seeds the state for the original content

    const editedHash = issueBodyHash("new title", "new body");
    const edited = await run(db, { reuse: true, bodyHash: editedHash });

    expect(edited.reused).toBe(false);
    expect(edited.intent).toBe("question");
    expect(state.created).toHaveLength(2);
    // The state now describes the content we just classified.
    expect(getIssueState(db, FACTS.repo, FACTS.number)).toMatchObject({ intent: "question", bodyHash: editedHash });
    db.close();
  });

  test("passes the issue text and label set through, wrapped as untrusted data", async () => {
    reset({ text: classificationText() });
    const db = openDatabase(tempDbPath());
    await run(db);

    const prompt = state.prompts[0]!;
    expect(prompt).toContain("<untrusted");
    expect(prompt).toContain("App crashes on empty input");
    expect(prompt).toContain("`bug`");
    expect(state.created[0]).toMatchObject({ agent: "gh-triage", directory: "/tmp/ghw-test-scratch/devcxl__xxxxxxxx" });
    db.close();
  });
});

describe("selectLabels", () => {
  test("keeps only allowed labels above the bar, without duplicates", () => {
    const result = selectLabels(
      [
        { name: "bug", confidence: 0.9 },
        { name: "feature", confidence: 0.4 },
        { name: "invented", confidence: 1 },
        { name: "bug", confidence: 0.7 },
      ],
      new Set(["bug", "feature"]),
      0.6,
    );
    expect(result.accepted).toEqual(["bug"]);
    expect(result.rejected).toEqual(["feature", "invented"]);
  });
});
