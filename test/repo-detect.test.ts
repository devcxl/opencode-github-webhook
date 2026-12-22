import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { detectGitHubRepo, parseGitHubRepo } from "../src/repo-detect.ts";
import { tempDir } from "./helpers.ts";

describe("GitHub repo detection", () => {
  test("parses common GitHub remote URL formats", () => {
    expect(parseGitHubRepo("https://github.com/devcxl/opencode-github-webhook.git")).toBe(
      "devcxl/opencode-github-webhook",
    );
    expect(parseGitHubRepo("https://github.com/devcxl/opencode-github-webhook")).toBe(
      "devcxl/opencode-github-webhook",
    );
    expect(parseGitHubRepo("git@github.com:devcxl/opencode-github-webhook.git")).toBe(
      "devcxl/opencode-github-webhook",
    );
    expect(parseGitHubRepo("ssh://git@github.com/devcxl/opencode-github-webhook.git")).toBe(
      "devcxl/opencode-github-webhook",
    );
    expect(parseGitHubRepo("git://github.com/devcxl/opencode-github-webhook.git")).toBe(
      "devcxl/opencode-github-webhook",
    );
  });

  test("ignores non-GitHub and malformed remotes", () => {
    expect(parseGitHubRepo("https://gitlab.com/a/b.git")).toBeNull();
    expect(parseGitHubRepo("not a url")).toBeNull();
    expect(parseGitHubRepo("https://github.com/only-owner")).toBeNull();
    expect(parseGitHubRepo("https://github.com/a/b/c")).toBeNull();
    expect(parseGitHubRepo("")).toBeNull();
  });

  test("detects origin from a git repository", () => {
    const dir = tempDir("ghw-git-");
    execFileSync("git", ["-C", dir, "init", "-q"]);
    execFileSync("git", ["-C", dir, "remote", "add", "origin", "git@github.com:devcxl/opencode-github-webhook.git"]);
    expect(detectGitHubRepo(dir)).toBe("devcxl/opencode-github-webhook");
  });

  test("returns null outside a git repository or without a GitHub remote", () => {
    const dir = tempDir("ghw-nogit-");
    expect(detectGitHubRepo(dir)).toBeNull();
    execFileSync("git", ["-C", dir, "init", "-q"]);
    execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://gitlab.com/a/b.git"]);
    expect(detectGitHubRepo(dir)).toBeNull();
  });
});
