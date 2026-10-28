import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 环境里 /tmp/opencode 专用于临时文件；没有它时退回系统 tmp 目录。 */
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
  /** fixture remote 的一个工作 clone，可直接当作 `localPath` 使用。 */
  clone: string;
}

/**
 * 一次性的"GitHub"：一个 bare 仓库，按 GitHub 的方式带上 `refs/pull/1/head`，再加一个工作 clone——
 * 它与真实环境的唯一差别就是 remote URL。
 */
export async function makeGitFixture(options: { commitMessage?: string } = {}): Promise<GitFixture> {
  const { runGitOrThrow } = await import("../src/workspace/git.ts");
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
  await runGitOrThrow(["checkout", "main"], { cwd: clone }); // 让 clone 停在 base branch 上
  return { root, remote, headSha, clone };
}

/** 只实现测试真正用到的那些方法；其余留空，避免每个测试重复样板。 */
export function fakeWorkspace(
  overrides: Partial<import("../src/jobs/context.ts").WorkspaceProvider>,
): import("../src/jobs/context.ts").WorkspaceProvider {
  const missing = async () => {
    throw new Error("this test did not provide that workspace capability");
  };
  return {
    review: missing,
    base: missing,
    remove: async () => {},
    scratch: async () => "/tmp/ghw-test-scratch",
    runTests: async ({ command }) => ({ command, exitCode: 0, durationMs: 0, outputTail: "", timedOut: false }),
    ...overrides,
  };
}
