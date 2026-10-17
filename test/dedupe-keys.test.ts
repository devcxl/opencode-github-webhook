import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/core/config.ts";
import { planReconciliation, type ReconcileSnapshot } from "../src/core/reconcile/plan.ts";
import { route } from "../src/core/router/route.ts";

/**
 * The dedupe key is the business identity of a piece of work (design §9.2) and a persisted
 * contract: the webhook router and the reconcile planner must build the *same bytes* for the same
 * work, or a reconcile cycle would queue a duplicate of a job that already exists.
 *
 * These tests pin both properties: the exact format (golden strings, so no refactor can change it
 * silently) and the agreement between the two construction sites.
 */

const REPO = "devcxl/xxxxxxxx";
const HEAD_SHA = "abc123";
const ISSUE_TITLE = "App crashes on empty input";
const ISSUE_BODY = "Steps: open the app, press Run, it crashes.";
/** Golden value: sha256(`${title}\n\n${body}`) truncated to 16 hex characters. */
const ISSUE_HASH = "ee826bf1280bf6a0";

const config = validateConfig({ repos: { [REPO]: {} } });

function issuePayload(): Record<string, unknown> {
  return {
    repository: { full_name: REPO },
    sender: { login: "reporter", type: "User" },
    issue: { number: 11, title: ISSUE_TITLE, body: ISSUE_BODY, author_association: "NONE" },
  };
}

function labeledIssuePayload(): Record<string, unknown> {
  return { ...issuePayload(), label: { name: "ready" } };
}

function pullPayload(): Record<string, unknown> {
  return {
    repository: { full_name: REPO },
    sender: { login: "devcxl", type: "User" },
    pull_request: {
      number: 7,
      draft: false,
      changed_files: 3,
      additions: 20,
      deletions: 5,
      head: { sha: HEAD_SHA, repo: { full_name: REPO } },
    },
  };
}

function routed(event: string, action: string, payload: Record<string, unknown>) {
  return route({ event, action, payload, config });
}

describe("dedupe keys: pinned formats", () => {
  test("review: review:{repo}#{n}@{headSha}", () => {
    const result = routed("pull_request", "opened", pullPayload());
    if (result.kind !== "review") throw new Error(`expected review, got ${result.kind}`);
    expect(result.dedupeKey).toBe(`review:${REPO}#7@${HEAD_SHA}`);
  });

  test("triage: triage:{repo}#{n}@{bodyHash16}", () => {
    const result = routed("issues", "opened", issuePayload());
    if (result.kind !== "triage") throw new Error(`expected triage, got ${result.kind}`);
    expect(result.dedupeKey).toBe(`triage:${REPO}#11@${ISSUE_HASH}`);
  });

  test("ready: ready:{repo}#{n}@{bodyHash16}", () => {
    const result = routed("issues", "labeled", labeledIssuePayload());
    if (result.kind !== "ready") throw new Error(`expected ready, got ${result.kind}`);
    expect(result.dedupeKey).toBe(`ready:${REPO}#11@${ISSUE_HASH}`);
  });
});

function snapshot(overrides: Partial<ReconcileSnapshot> = {}): ReconcileSnapshot {
  return {
    repo: REPO,
    pulls: [],
    readyIssues: [],
    knownJobs: [],
    availableKinds: ["review", "ready", "triage"],
    ...overrides,
  };
}

function pull() {
  return { number: 7, headSha: HEAD_SHA, draft: false, fromFork: false, changedFiles: 2, changedLines: 20 };
}

describe("dedupe keys: router and reconcile planner agree byte for byte", () => {
  test("review work", () => {
    const result = routed("pull_request", "opened", pullPayload());
    if (result.kind !== "review") throw new Error("expected a review route");
    const plan = planReconciliation({ snapshot: snapshot({ pulls: [pull()] }), config });
    expect(plan.requests.find((request) => request.kind === "review")?.dedupeKey).toBe(result.dedupeKey);
  });

  test("ready work", () => {
    const result = routed("issues", "labeled", labeledIssuePayload());
    if (result.kind !== "ready") throw new Error("expected a ready route");
    const plan = planReconciliation({
      snapshot: snapshot({ readyIssues: [{ number: 11, bodyHash: ISSUE_HASH, labelActor: "devcxl" }] }),
      config,
    });
    expect(plan.requests.find((request) => request.kind === "ready")?.dedupeKey).toBe(result.dedupeKey);
  });
});
