import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "../src/core/log.ts";
import { runGitOrThrow } from "../src/core/workspace/git.ts";
import { provisionWorkspace, removeWorkspace } from "../src/core/workspace/provision.ts";
import { tempDir } from "./helpers.ts";

const logger = createLogger({ level: "error", write: () => {} });
const cleanups: string[] = [];

afterAll(async () => {
  for (const path of cleanups) await import("node:fs/promises").then((fs) => fs.rm(path, { recursive: true, force: true }));
});

/**
 * Build a throwaway "GitHub": a bare repository that carries `refs/pull/1/head` the same way
 * GitHub does, plus a working clone whose only difference from a real setup is the remote URL.
 */
async function makeFakeRemote(): Promise<{ remote: string; root: string; headSha: string }> {
  const root = tempDir("ghw-ws-");
  cleanups.push(root);
  const seed = join(root, "seed");
  const remote = join(root, "origin.git");

  await mkdir(seed, { recursive: true });
  await runGitOrThrow(["init", "-b", "main"], { cwd: seed });
  await writeFile(join(seed, "app.ts"), "export const value = 1;\n");
  await runGitOrThrow(["add", "."], { cwd: seed });
  await runGitOrThrow(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"], { cwd: seed });

  await runGitOrThrow(["clone", "--bare", seed, remote], { cwd: root });

  const head = join(root, "head");
  await runGitOrThrow(["clone", remote, head], { cwd: root });
  await runGitOrThrow(["checkout", "-b", "feature/review-me"], { cwd: head });
  await writeFile(join(head, "app.ts"), "export const value = 2;\nexport const extra = 3;\n");
  await writeFile(join(head, "new-file.ts"), "export const added = true;\n");
  await runGitOrThrow(["add", "."], { cwd: head });
  await runGitOrThrow(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "change app and add file"], { cwd: head });
  await runGitOrThrow(["push", "origin", "HEAD:refs/heads/feature/review-me"], { cwd: head });

  const headSha = (await runGitOrThrow(["rev-parse", "HEAD"], { cwd: head })).stdout.trim();
  await runGitOrThrow(["update-ref", "refs/pull/1/head", headSha], { cwd: remote });
  return { remote, root, headSha };
}

describe("workspace provisioning", () => {
  /**
   * Regression guard: a missing `cwd` made git operate on the repository the test process ran in.
   * That silently passed the assertions above while polluting the project repository, so assert
   * that this repository stays clean of our refs and worktrees.
   */
  test("never touches the repository the tests themselves run in", async () => {
    const projectRepo = new URL("..", import.meta.url).pathname;
    const refs = await runGitOrThrow(["for-each-ref", "--format=%(refname)", "refs/ghw/"], { cwd: projectRepo });
    expect(refs.stdout.trim()).toBe("");
  });

  test("clones a cache, fetches the pull ref, checks out a worktree and writes the diff", async () => {
    const { remote, root, headSha } = await makeFakeRemote();
    const worktreesRoot = join(root, "worktrees");

    const workspace = await provisionWorkspace({
      repo: "local/fake",
      prNumber: 1,
      baseRef: "main",
      jobId: "job-1",
      remoteUrl: `file://${remote}`,
      token: "unused-for-file-remote",
      worktreesRoot,
      maxDiffLines: 1000,
      logger,
    });

    expect(workspace.headSha).toBe(headSha);
    expect(workspace.truncated).toBe(false);
    expect(workspace.path.startsWith(worktreesRoot)).toBe(true);

    const diff = await readFile(workspace.diffPath, "utf8");
    expect(diff).toContain("+export const extra = 3;");
    expect(diff).toContain("new-file.ts");

    const changed = await readFile(workspace.changedFilesPath, "utf8");
    expect(changed).toContain("M\tapp.ts");
    expect(changed).toContain("A\tnew-file.ts");

    // The worktree really contains the pull request content.
    const checkedOut = await readFile(join(workspace.path, "new-file.ts"), "utf8");
    expect(checkedOut).toContain("added = true");

    await removeWorkspace(workspace, logger);
    const stillThere = await import("node:fs/promises").then((fs) =>
      fs
        .stat(workspace.path)
        .then(() => true)
        .catch(() => false),
    );
    expect(stillThere).toBe(false);
  });

  test("reuses a local clone when localPath is configured", async () => {
    const { remote, root } = await makeFakeRemote();
    const local = join(root, "local-clone");
    await runGitOrThrow(["clone", remote, local], { cwd: root });
    await runGitOrThrow(["checkout", "main"], { cwd: local });

    const workspace = await provisionWorkspace({
      repo: "local/fake",
      prNumber: 1,
      baseRef: "main",
      jobId: "job-2",
      localPath: local,
      remoteUrl: `file://${remote}`,
      token: "unused",
      worktreesRoot: join(root, "worktrees"),
      maxDiffLines: 1000,
      logger,
    });

    expect(workspace.sourceRepo).toBe(local);
    expect(await readFile(workspace.diffPath, "utf8")).toContain("new-file.ts");

    // The user's working copy is untouched: still on main, working tree clean.
    const branch = (await runGitOrThrow(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: local })).stdout.trim();
    expect(branch).toBe("main");
    const status = (await runGitOrThrow(["status", "--porcelain"], { cwd: local })).stdout.trim();
    expect(status).toBe("");

    await removeWorkspace(workspace, logger);
  });

  test("truncates a diff that exceeds the limit", async () => {
    const { remote, root } = await makeFakeRemote();
    const workspace = await provisionWorkspace({
      repo: "local/fake",
      prNumber: 1,
      baseRef: "main",
      jobId: "job-3",
      remoteUrl: `file://${remote}`,
      token: "unused",
      worktreesRoot: join(root, "worktrees"),
      maxDiffLines: 2,
      logger,
    });
    expect(workspace.truncated).toBe(true);
    expect(await readFile(workspace.diffPath, "utf8")).toContain("diff truncated at 2 lines");
    await removeWorkspace(workspace, logger);
  });

  test("a missing pull ref fails with a readable error", async () => {
    const { remote, root } = await makeFakeRemote();
    await expect(
      provisionWorkspace({
        repo: "local/fake",
        prNumber: 999,
        baseRef: "main",
        jobId: "job-4",
        remoteUrl: `file://${remote}`,
        token: "unused",
        worktreesRoot: join(root, "worktrees"),
        maxDiffLines: 1000,
        logger,
      }),
    ).rejects.toThrow(/git fetch/);
  });
});
