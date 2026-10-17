import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/core/config.ts";
import { route } from "../src/core/router/route.ts";

const config = validateConfig({
  repos: {
    "devcxl/xxxxxxxx": { review: { maxChangedFiles: 10, maxDiffLines: 500 } },
    "devcxl/small": {},
  },
});

function payload(overrides: Record<string, unknown> = {}, pullOverrides: Record<string, unknown> = {}) {
  return {
    action: "opened",
    repository: { full_name: "devcxl/xxxxxxxx" },
    sender: { login: "devcxl", type: "User" },
    pull_request: {
      number: 7,
      draft: false,
      changed_files: 3,
      additions: 20,
      deletions: 5,
      head: { sha: "abc123", repo: { full_name: "devcxl/xxxxxxxx" } },
      ...pullOverrides,
    },
    ...overrides,
  };
}

function decide(event: string, body: Record<string, unknown>, action: string | null = "opened") {
  return route({ event, action, payload: body, config });
}

describe("router: review path", () => {
  test("routes a normal pull_request.opened to a review job", () => {
    const result = decide("pull_request", payload());
    expect(result).toMatchObject({
      kind: "review",
      repo: "devcxl/xxxxxxxx",
      targetNumber: 7,
      headSha: "abc123",
      dedupeKey: "review:devcxl/xxxxxxxx#7@abc123",
    });
  });

  test("accepts ready_for_review, reopened and synchronize", () => {
    for (const action of ["ready_for_review", "reopened", "synchronize"]) {
      expect(decide("pull_request", payload(), action).kind).toBe("review");
    }
  });

  test("ignores other actions and other events", () => {
    expect(decide("pull_request", payload(), "closed")).toMatchObject({ kind: "none", reason: "action-not-handled:closed" });
    expect(decide("push", payload(), null)).toMatchObject({ kind: "none", reason: "event-not-handled:push" });
    expect(decide("issues", payload(), "opened")).toMatchObject({ kind: "none", reason: "no-issue-facts" }); // PR 形状的 payload 里没有 issue 对象
  });

  test("ignores an unconfigured repository", () => {
    const body = payload({ repository: { full_name: "someone/other" } });
    expect(decide("pull_request", body)).toMatchObject({ kind: "none", reason: "repo-not-configured:someone/other" });
  });

  test("ignores drafts, bots, forks and oversized pull requests", () => {
    expect(decide("pull_request", payload({}, { draft: true }))).toMatchObject({ kind: "none", reason: "draft" });
    expect(decide("pull_request", payload({ sender: { login: "dependabot[bot]", type: "Bot" } }))).toMatchObject({
      kind: "none",
      reason: "sender-is-bot",
    });
    const fork = payload({}, { head: { sha: "abc123", repo: { full_name: "someone/xxxxxxxx" } } });
    expect(decide("pull_request", fork)).toMatchObject({ kind: "none", reason: "fork-not-allowed" });
    const deletedFork = payload({}, { head: { sha: "abc123", repo: null } });
    expect(decide("pull_request", deletedFork)).toMatchObject({ kind: "none", reason: "fork-not-allowed" });
    expect(decide("pull_request", payload({}, { changed_files: 40 }))).toMatchObject({
      kind: "none",
      reason: "too-many-files:40",
    });
    expect(decide("pull_request", payload({}, { additions: 900, deletions: 200 }))).toMatchObject({
      kind: "none",
      reason: "diff-too-large:1100",
    });
  });

  test("ignores repositories where review is disabled", () => {
    const local = validateConfig({ repos: { "devcxl/xxxxxxxx": { review: { enabled: false } } } });
    const result = route({ event: "pull_request", action: "opened", payload: payload(), config: local });
    expect(result).toMatchObject({ kind: "none", reason: "review-disabled" });
  });

  test("allows forks when the repository opts in", () => {
    const local = validateConfig({ repos: { "devcxl/xxxxxxxx": { allowForks: true } } });
    const fork = payload({}, { head: { sha: "abc123", repo: { full_name: "someone/xxxxxxxx" } } });
    const result = route({ event: "pull_request", action: "opened", payload: fork, config: local });
    expect(result).toMatchObject({ kind: "review" });
  });

  test("the dedupe key changes with the head sha so a new push is reviewed again", () => {
    const first = decide("pull_request", payload());
    const second = decide("pull_request", payload({}, { head: { sha: "def456", repo: { full_name: "devcxl/xxxxxxxx" } } }));
    expect(first.kind === "review" && second.kind === "review" && first.dedupeKey !== second.dedupeKey).toBe(true);
  });
});

function issuePayload(options: { association?: string; title?: string; body?: string; isPull?: boolean } = {}) {
  return {
    action: "opened",
    repository: { full_name: "devcxl/xxxxxxxx" },
    sender: { login: "reporter", type: "User" },
    issue: {
      number: 11,
      title: options.title ?? "App crashes on empty input",
      body: options.body ?? "Steps: open the app, press Run, it crashes.",
      author_association: options.association ?? "NONE",
      ...(options.isPull ? { pull_request: { url: "https://api.github.com/repos/x/y/pulls/11" } } : {}),
    },
  };
}

describe("router: triage path", () => {
  test("routes issues.opened to a triage job", () => {
    const result = decide("issues", issuePayload());
    expect(result).toMatchObject({ kind: "triage", repo: "devcxl/xxxxxxxx", targetNumber: 11, headSha: null });
    if (result.kind === "triage") expect(result.dedupeKey).toMatch(/^triage:devcxl\/xxxxxxxx#11@[0-9a-f]{16}$/);
  });

  test("accepts reopened and edited", () => {
    expect(decide("issues", issuePayload(), "reopened").kind).toBe("triage");
    expect(decide("issues", issuePayload(), "edited").kind).toBe("triage");
  });

  test("a pull request in the issues stream is not triaged", () => {
    expect(decide("issues", issuePayload({ isPull: true }))).toMatchObject({
      kind: "none",
      reason: "issue-is-pull-request",
    });
  });

  test("an edit produces a new dedupe key, a replay does not", () => {
    const first = decide("issues", issuePayload());
    const replay = decide("issues", issuePayload());
    const edited = decide("issues", issuePayload({ body: "Steps changed: press Run twice." }));
    expect(first.kind === "triage" && replay.kind === "triage" && first.dedupeKey).toBe(
      replay.kind === "triage" ? replay.dedupeKey : "",
    );
    expect(edited.kind === "triage" && edited.dedupeKey).not.toBe(first.kind === "triage" ? first.dedupeKey : "");
  });

  test("honours the association gate when configured", () => {
    const gated = validateConfig({
      repos: { "devcxl/xxxxxxxx": { triage: { allowedAssociations: ["OWNER", "MEMBER", "COLLABORATOR"] } } },
    });
    const none = route({ event: "issues", action: "opened", payload: issuePayload(), config: gated });
    expect(none).toMatchObject({ kind: "none", reason: "association-not-allowed:NONE" });

    const member = route({
      event: "issues",
      action: "opened",
      payload: issuePayload({ association: "MEMBER" }),
      config: gated,
    });
    expect(member.kind).toBe("triage");
  });

  test("ignores bots and repositories with triage disabled", () => {
    expect(decide("issues", issuePayload({}), "opened")).toBeTruthy();
    const botBody = issuePayload();
    botBody.sender = { login: "renovate[bot]", type: "Bot" } as never;
    expect(decide("issues", botBody)).toMatchObject({ kind: "none", reason: "sender-is-bot" });

    const off = validateConfig({ repos: { "devcxl/xxxxxxxx": { triage: { enabled: false } } } });
    expect(route({ event: "issues", action: "opened", payload: issuePayload(), config: off })).toMatchObject({
      kind: "none",
      reason: "triage-disabled",
    });
  });
});
