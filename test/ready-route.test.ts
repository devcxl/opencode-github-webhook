import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/core/config.ts";
import { route } from "../src/core/router/route.ts";
import { issueBodyHash } from "../src/core/business-keys.ts";

const config = validateConfig({ repos: { "devcxl/xxxxxxxx": { ready: { label: "ready" } } } });

function labelledPayload(options: { label?: string; association?: string; login?: string; body?: string } = {}) {
  return {
    action: "labeled",
    label: { name: options.label ?? "ready" },
    repository: { full_name: "devcxl/xxxxxxxx" },
    sender: { login: options.login ?? "maintainer", type: "User" },
    issue: {
      number: 11,
      title: "App crashes on empty input",
      body: options.body ?? "Steps: press Run with no data.",
      state: "open",
      author_association: options.association ?? "NONE",
      labels: [{ name: "ready" }],
    },
  };
}

// ready 路由不查 author_association：打标签者有没有写权限，由 ready job 自己对照仓库真实权限核（见 ready-job.test.ts）。
describe("router: ready authorisation", () => {
  test("routes a ready label to a ready job", () => {
    const result = route({ event: "issues", action: "labeled", payload: labelledPayload(), config });
    expect(result).toMatchObject({ kind: "ready", repo: "devcxl/xxxxxxxx", targetNumber: 11, reason: "labeled:ready" });
    if (result.kind === "ready") {
      expect(result.dedupeKey).toBe(`ready:devcxl/xxxxxxxx#11@${issueBodyHash("App crashes on empty input", "Steps: press Run with no data.")}`);
    }
  });

  test("ignores any other label", () => {
    const result = route({ event: "issues", action: "labeled", payload: labelledPayload({ label: "bug" }), config });
    expect(result).toMatchObject({ kind: "none", reason: "label-not-ready:bug" });
  });

  test("ignores bot actors", () => {
    const payload = labelledPayload();
    payload.sender = { login: "some-app[bot]", type: "Bot" } as never;
    expect(route({ event: "issues", action: "labeled", payload, config })).toMatchObject({
      kind: "none",
      reason: "sender-is-bot",
    });
  });

  test("a ready-labelled pull request is not a work order for an agent", () => {
    const payload = labelledPayload();
    (payload.issue as Record<string, unknown>).pull_request = { url: "https://api.github.com/repos/x/y/pulls/11" };
    expect(route({ event: "issues", action: "labeled", payload, config })).toMatchObject({
      kind: "none",
      reason: "issue-is-pull-request",
    });
  });

  test("unlabelling is not work, and neither is an unconfigured repository", () => {
    expect(route({ event: "issues", action: "unlabeled", payload: labelledPayload(), config })).toMatchObject({
      kind: "none",
      reason: "action-not-handled:unlabeled",
    });
    const payload = labelledPayload();
    payload.repository = { full_name: "someone/else" } as never;
    expect(route({ event: "issues", action: "labeled", payload, config })).toMatchObject({
      kind: "none",
      reason: "repo-not-configured:someone/else",
    });
  });

  test("an edited issue gets a fresh authorisation key", () => {
    const first = route({ event: "issues", action: "labeled", payload: labelledPayload(), config });
    const edited = route({
      event: "issues",
      action: "labeled",
      payload: labelledPayload({ body: "Steps changed: press Run twice." }),
      config,
    });
    expect(first.kind === "ready" && edited.kind === "ready" && first.dedupeKey).not.toBe(
      edited.kind === "ready" ? edited.dedupeKey : "",
    );
  });

  test("the ready label is configured per repository", () => {
    const custom = validateConfig({ repos: { "devcxl/xxxxxxxx": { ready: { label: "agent-go" } } } });
    expect(route({ event: "issues", action: "labeled", payload: labelledPayload({ label: "ready" }), config: custom })).toMatchObject(
      { kind: "none", reason: "label-not-ready:ready" },
    );
    expect(
      route({ event: "issues", action: "labeled", payload: labelledPayload({ label: "agent-go" }), config: custom }),
    ).toMatchObject({ kind: "ready" });
  });
});
