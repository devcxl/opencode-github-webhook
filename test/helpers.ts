import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The environment keeps /tmp/opencode for scratch work; fall back to the system tmp dir. */
export function scratchRoot(): string {
  return existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
}

export function tempDir(prefix = "ghw-test-"): string {
  return mkdtempSync(join(scratchRoot(), prefix));
}

export function tempDbPath(): string {
  return join(tempDir(), "ghw.db");
}

export interface GitFixture {
  root: string;
  remote: string;
  headSha: string;
  /** A working clone of the fixture remote, usable as `localPath`. */
  clone: string;
}

/**
 * A throwaway "GitHub": a bare repository carrying `refs/pull/1/head` the way GitHub does, plus a
 * working clone whose only difference from a real setup is the remote URL.
 */
export async function makeGitFixture(options: { commitMessage?: string } = {}): Promise<GitFixture> {
  const { runGitOrThrow } = await import("../src/core/workspace/git.ts");
  const root = tempDir("ghw-git-");
  const seed = join(root, "seed");
  const remote = join(root, "origin.git");
  const clone = join(root, "clone");

  await mkdir(seed, { recursive: true });
  await runGitOrThrow(["init", "-b", "main"], { cwd: seed });
  await writeFile(join(seed, "app.ts"), "export const value = 1;\n");
  await runGitOrThrow(["add", "."], { cwd: seed });
  await runGitOrThrow(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"], { cwd: seed });
  await runGitOrThrow(["clone", "--bare", seed, remote], { cwd: root });

  await runGitOrThrow(["clone", remote, clone], { cwd: root });
  await runGitOrThrow(["config", "user.email", "t@t"], { cwd: clone });
  await runGitOrThrow(["config", "user.name", "t"], { cwd: clone });
  await writeFile(join(clone, "app.ts"), "export const value = 2;\nexport const extra = 3;\n");
  await writeFile(join(clone, "new-file.ts"), "export const added = true;\n");
  await runGitOrThrow(["add", "."], { cwd: clone });
  await runGitOrThrow(["commit", "-m", options.commitMessage ?? "change app and add file"], { cwd: clone });
  await runGitOrThrow(["push", "origin", "HEAD:refs/heads/feature/review-me"], { cwd: clone });

  const headSha = (await runGitOrThrow(["rev-parse", "HEAD"], { cwd: clone })).stdout.trim();
  await runGitOrThrow(["update-ref", "refs/pull/1/head", headSha], { cwd: remote });
  await runGitOrThrow(["checkout", "main"], { cwd: clone }); // leave the clone on the base branch
  return { root, remote, headSha, clone };
}
