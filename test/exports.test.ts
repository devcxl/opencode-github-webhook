import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger, type Logger } from "../src/core/log.ts";
import { createGitHubClient } from "../src/core/github/client.ts";
import { exportPathFor, exportReviewMarkdown } from "../src/core/exports/export.ts";
import { tempDir } from "./helpers.ts";

const logger: Logger = createLogger({ level: "error", write: () => {} });

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function makeGithub(reviews: unknown[]) {
  return createGitHubClient({
    apiBase: "https://api.github.com",
    token: "secret-token",
    logger,
    sleep: async () => {},
    fetchImpl: async (url) => {
      const href = String(url);
      if (href.includes("/reviews")) return jsonResponse(reviews);
      throw new Error(`unexpected request ${href}`);
    },
  });
}

describe("review export", () => {
  test("writes the latest review body as the Markdown file", async () => {
    const root = tempDir("ghw-exports-");
    const reviews = [
      { id: 11, state: "COMMENTED", body: "first review\n", user: { login: "devcxl" }, commit_id: "abc123" },
      { id: 12, state: "COMMENTED", body: "第二版的评审结论。", user: { login: "devcxl" }, commit_id: "abc123" },
    ];
    const result = await exportReviewMarkdown(
      {
        github: makeGithub(reviews),
        exportsRoot: root,
        logger,
        dryRun: false,
      },
      { repo: "devcxl/xxxxxxxx", number: 7 },
    );

    expect(result.path).toBe(join(root, "devcxl__xxxxxxxx#7.md"));
    const written = readFileSync(result.path!, "utf8");
    expect(written).toBe("第二版的评审结论。\n");
    expect(existsSync(join(root, "devcxl__xxxxxxxx#7.md"))).toBe(true);
  });

  test("returns null when the pull request has no review", async () => {
    const root = tempDir("ghw-exports-");
    const result = await exportReviewMarkdown(
      {
        github: makeGithub([]),
        exportsRoot: root,
        logger,
        dryRun: false,
      },
      { repo: "devcxl/xxxxxxxx", number: 7 },
    );

    expect(result.path).toBeNull();
    expect(existsSync(join(root, "devcxl__xxxxxxxx#7.md"))).toBe(false);
  });

  test("skips the write while dry run is on", async () => {
    const root = tempDir("ghw-exports-");
    const result = await exportReviewMarkdown(
      {
        github: makeGithub([{ id: 12, state: "COMMENTED", body: "评审结论", user: { login: "devcxl" }, commit_id: "abc123" }]),
        exportsRoot: root,
        logger,
        dryRun: true,
      },
      { repo: "devcxl/xxxxxxxx", number: 7 },
    );

    expect(result.path).toBeNull();
    expect(existsSync(join(root, "devcxl__xxxxxxxx#7.md"))).toBe(false);
  });
});

describe("exportPathFor", () => {
  test("sanitizes the repository name into a file name", () => {
    expect(exportPathFor("/var/state/exports", "devcxl/xxxxxxxx", 7)).toBe("/var/state/exports/devcxl__xxxxxxxx#7.md");
  });
});
