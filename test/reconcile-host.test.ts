import { describe, expect, test } from "bun:test";
import { validateConfig, type Config } from "../src/core/config.ts";
import type { GitHubClient } from "../src/core/github/client.ts";
import { createLogger } from "../src/core/log.ts";
import type { SnapshotPullRequest, SnapshotReadyIssue } from "../src/core/reconcile/plan.ts";
import { openDatabase } from "../src/core/store/db.ts";
import { listJobs } from "../src/core/store/jobs.ts";
import { getSyncState } from "../src/core/store/syncState.ts";
import { createReconciler } from "../src/host/reconcile.ts";
import { tempDbPath } from "./helpers.ts";

const REPO = "devcxl/xxxxxxxx";
const logger = createLogger({ level: "error", write: () => {} });

function makeConfig(overrides: { dryRun?: boolean; reconcile?: Record<string, unknown> } = {}): Config {
  return validateConfig({
    dryRun: overrides.dryRun ?? false,
    reconcile: { enabled: true, intervalMs: 60_000, ...overrides.reconcile },
    repos: { [REPO]: { baseBranch: "main" } },
  });
}

const PULL: SnapshotPullRequest = {
  number: 7,
  headSha: "abc123",
  draft: false,
  fromFork: false,
  changedFiles: 2,
  changedLines: 20,
};
const READY: SnapshotReadyIssue = { number: 11, bodyHash: "hash1", labelActor: "devcxl" };

function setup(options: { config?: Config; pulls?: SnapshotPullRequest[]; ready?: SnapshotReadyIssue[] } = {}) {
  const db = openDatabase(tempDbPath());
  const config = options.config ?? makeConfig();
  let fetchCount = 0;
  const reconciler = createReconciler({
    config,
    db,
    logger,
    github: {} as GitHubClient, // the fetchers below are injected; no request leaves this test
    availableKinds: ["review", "ready", "triage"],
    fetchPulls: async () => {
      fetchCount += 1;
      return options.pulls ?? [PULL];
    },
    fetchReady: async () => {
      fetchCount += 1;
      return options.ready ?? [];
    },
  });
  return { db, config, reconciler, fetches: () => fetchCount };
}

describe("reconciler", () => {
  test("queues the missed review and records what it saw", async () => {
    const { db, reconciler } = setup();

    const reports = await reconciler.runOnce();

    expect(reports).toHaveLength(1);
    expect(reports[0]!.queued.map((request) => `${request.kind}#${request.targetNumber}`)).toEqual(["review#7"]);
    const jobs = listJobs(db);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "review", repo: REPO, targetNumber: 7, headSha: "abc123", deliveryId: null });
    expect(JSON.parse(jobs[0]!.payload)).toMatchObject({ source: "reconcile" });
    expect(getSyncState(db, REPO)).toMatchObject({ prCursor: "7", issueCursor: "0" });
    db.close();
  });

  test("a second cycle finds nothing to do (the job is already there)", async () => {
    const { db, reconciler } = setup();

    await reconciler.runOnce();
    const second = await reconciler.runOnce();

    expect(second[0]!.queued).toEqual([]);
    expect(second[0]!.skipped).toEqual([{ target: `${REPO}#7`, reason: "job-queued" }]);
    expect(listJobs(db)).toHaveLength(1);
    db.close();
  });

  test("a reconciled ready job carries the label author, so the handler can authorise it", async () => {
    const { db, reconciler } = setup({ pulls: [], ready: [READY] });

    await reconciler.runOnce();

    const job = listJobs(db)[0]!;
    expect(job.kind).toBe("ready");
    expect(JSON.parse(job.payload)).toMatchObject({ source: "reconcile", sender: { login: "devcxl" } });
    db.close();
  });

  test("an anonymous label author is not queued at all (nobody to authorise)", async () => {
    const { db, reconciler } = setup({ pulls: [], ready: [{ ...READY, labelActor: null }] });

    const reports = await reconciler.runOnce();

    expect(reports[0]!.queued).toEqual([]);
    expect(reports[0]!.skipped).toEqual([{ target: `${REPO}#11`, reason: "no-label-actor" }]);
    expect(listJobs(db)).toHaveLength(0);
    db.close();
  });

  test("dry run prints the plan and queues nothing", async () => {
    const { db, reconciler } = setup({ config: makeConfig({ dryRun: true }) });

    const reports = await reconciler.runOnce();

    expect(reports[0]!.queued).toEqual([]); // nothing was enqueued
    expect(listJobs(db)).toHaveLength(0);
    expect(getSyncState(db, REPO)).toMatchObject({ prCursor: "7" }); // it still records what it saw
    db.close();
  });

  test("uses two requests per repository and no more when nothing is ready", async () => {
    const { db, reconciler, fetches } = setup();

    await reconciler.runOnce();

    expect(fetches()).toBe(2); // one for open pull requests, one for ready issues
    db.close();
  });

  test("stops queueing while the worker is paused", async () => {
    const db = openDatabase(tempDbPath());
    const config = makeConfig();
    const reconciler = createReconciler({
      config,
      db,
      logger,
      github: {} as GitHubClient,
      availableKinds: ["review"],
      isPaused: () => true,
      fetchPulls: async () => [PULL],
      fetchReady: async () => [],
    });

    const reports = await reconciler.runOnce();

    expect(reports).toEqual([]);
    expect(listJobs(db)).toHaveLength(0);
    db.close();
  });

  test("does nothing at all when reconcile is switched off", async () => {
    const { db, reconciler, fetches } = setup({ config: makeConfig({ reconcile: { enabled: false } }) });

    expect(await reconciler.runOnce()).toEqual([]);
    expect(fetches()).toBe(0);
    db.close();
  });

  test("one broken repository does not stop the others", async () => {
    const db = openDatabase(tempDbPath());
    const config = validateConfig({
      dryRun: false, // otherwise the reconciler prints instead of queueing
      repos: { [REPO]: {}, "devcxl/other": {} },
    });
    const reconciler = createReconciler({
      config,
      db,
      logger,
      github: {} as GitHubClient,
      availableKinds: ["review"],
      fetchPulls: async (repo) => {
        if (repo === "devcxl/other") throw new Error("boom");
        return [PULL];
      },
      fetchReady: async () => [],
    });

    const reports = await reconciler.runOnce();

    expect(reports).toHaveLength(1);
    expect(reports[0]!.repo).toBe(REPO);
    expect(listJobs(db)).toHaveLength(1);
    db.close();
  });
});
