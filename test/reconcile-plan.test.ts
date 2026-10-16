import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/core/config.ts";
import { planReconciliation, type ReconcileSnapshot } from "../src/core/reconcile/plan.ts";

const REPO = "devcxl/xxxxxxxx";

function config(overrides: Record<string, unknown> = {}) {
  return validateConfig({
    repos: { [REPO]: { review: { maxChangedFiles: 40, maxDiffLines: 4000 }, ...overrides } },
  });
}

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

function pull(overrides: Partial<ReconcileSnapshot["pulls"][number]> = {}) {
  return { number: 7, headSha: "abc123", draft: false, fromFork: false, changedFiles: 2, changedLines: 20, ...overrides };
}

describe("reconcile planner: pull requests", () => {
  test("queues a review for an open pull request that has no job", () => {
    const plan = planReconciliation({ snapshot: snapshot({ pulls: [pull()] }), config: config() });
    expect(plan.requests).toEqual([
      {
        kind: "review",
        repo: REPO,
        targetNumber: 7,
        dedupeKey: `review:${REPO}#7@abc123`,
        priority: 20,
        reason: "unreviewed-head:abc123",
      },
    ]);
    expect(plan.skipped).toEqual([]);
  });

  test("never queues work that already has a job (queued, running or succeeded)", () => {
    const plan = planReconciliation({
      snapshot: snapshot({
        pulls: [pull()],
        knownJobs: [{ dedupeKey: `review:${REPO}#7@abc123`, status: "succeeded" }],
      }),
      config: config(),
    });
    expect(plan.requests).toEqual([]);
    expect(plan.skipped).toEqual([{ target: `${REPO}#7`, reason: "job-succeeded" }]);
  });

  test("a new head is new work, even for the same pull request", () => {
    const plan = planReconciliation({
      snapshot: snapshot({ pulls: [pull({ headSha: "def456" })], knownJobs: [{ dedupeKey: `review:${REPO}#7@abc123`, status: "queued" }] }),
      config: config(),
    });
    expect(plan.requests[0]?.dedupeKey).toBe(`review:${REPO}#7@def456`);
  });

  test("gives a reason for every pull request it leaves alone", () => {
    const plan = planReconciliation({
      snapshot: snapshot({
        pulls: [
          pull({ number: 1, draft: true }),
          pull({ number: 2, fromFork: true }),
          pull({ number: 3, changedFiles: 500 }),
          pull({ number: 4, changedLines: 9000 }),
        ],
      }),
      config: config(),
    });
    expect(plan.requests).toEqual([]);
    expect(plan.skipped).toEqual([
      { target: `${REPO}#1`, reason: "draft" },
      { target: `${REPO}#2`, reason: "fork-not-allowed" },
      { target: `${REPO}#3`, reason: "too-many-files:500" },
      { target: `${REPO}#4`, reason: "diff-too-large:9000" },
    ]);
  });

  test("does not queue a kind this process cannot run", () => {
    const plan = planReconciliation({
      snapshot: snapshot({ pulls: [pull()], availableKinds: ["triage"] }),
      config: config(),
    });
    expect(plan.requests).toEqual([]);
    expect(plan.skipped).toEqual([]); // not "skipped work" — this process simply does not do reviews
  });

  test("respects a repository with review switched off, and one that is not configured", () => {
    expect(
      planReconciliation({ snapshot: snapshot({ pulls: [pull()] }), config: config({ review: { enabled: false } }) }).requests,
    ).toEqual([]);
    expect(
      planReconciliation({ snapshot: snapshot({ repo: "someone/else" }), config: config() }).skipped,
    ).toEqual([{ target: "someone/else", reason: "repo-not-configured" }]);
  });
});

describe("reconcile planner: ready issues", () => {
  test("queues work for a ready issue whose job is gone", () => {
    const plan = planReconciliation({
      snapshot: snapshot({ readyIssues: [{ number: 11, bodyHash: "hash1", labelActor: "devcxl" }] }),
      config: config(),
    });
    expect(plan.requests).toEqual([
      {
        kind: "ready",
        repo: REPO,
        targetNumber: 11,
        dedupeKey: `ready:${REPO}#11@hash1`,
        priority: 30,
        reason: "ready-label-by:devcxl",
        actor: "devcxl",
      },
    ]);
  });

  test("an edited issue is new work; an unchanged one with a live job is not", () => {
    const live = planReconciliation({
      snapshot: snapshot({
        readyIssues: [{ number: 11, bodyHash: "hash1", labelActor: "devcxl" }],
        knownJobs: [{ dedupeKey: `ready:${REPO}#11@hash1`, status: "succeeded" }],
      }),
      config: config(),
    });
    expect(live.requests).toEqual([]);
    expect(live.skipped).toEqual([{ target: `${REPO}#11`, reason: "job-succeeded" }]);

    const edited = planReconciliation({
      snapshot: snapshot({
        readyIssues: [{ number: 11, bodyHash: "hash2", labelActor: "devcxl" }],
        knownJobs: [{ dedupeKey: `ready:${REPO}#11@hash1`, status: "succeeded" }],
      }),
      config: config(),
    });
    expect(edited.requests[0]?.dedupeKey).toBe(`ready:${REPO}#11@hash2`);
  });

  test("refuses to queue ready work when it cannot name who authorised it", () => {
    // The label is the authorisation, so a reconcile cycle must not act on an anonymous one.
    const plan = planReconciliation({
      snapshot: snapshot({ readyIssues: [{ number: 11, bodyHash: "hash1", labelActor: null }] }),
      config: config(),
    });
    expect(plan.requests).toEqual([]);
    expect(plan.skipped).toEqual([{ target: `${REPO}#11`, reason: "no-label-actor" }]);
  });

  test("does not queue ready work when the ready kind is unavailable", () => {
    const plan = planReconciliation({
      snapshot: snapshot({
        readyIssues: [{ number: 11, bodyHash: "hash1", labelActor: "devcxl" }],
        availableKinds: ["review"],
      }),
      config: config(),
    });
    expect(plan.requests).toEqual([]);
  });
});
