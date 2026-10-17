import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "../src/core/log.ts";
import { runGit, runGitOrThrow } from "../src/core/workspace/git.ts";
import { provisionWorkspace, removeWorkspace } from "../src/core/workspace/provision.ts";
import { prepareScratchDir, scratchPath } from "../src/core/workspace/scratch.ts";
import { makeGitFixture, tempDir } from "./helpers.ts";

const logger = createLogger({ level: "error", write: () => {} });
const cleanups: string[] = [];
const projectRepo = new URL("..", import.meta.url).pathname;

/**
 * 回归护栏：git 调用曾经不带显式 cwd，于是悄悄作用在测试进程碰巧所在的那个仓库上
 * （而且断言照样通过）。这里断言 provision 不会给本仓库增删 ref。
 */
async function projectRefs(): Promise<string> {
  return (await runGit(["for-each-ref", "--format=%(refname)", "refs/ghw/"], { cwd: projectRepo })).stdout;
}

afterAll(async () => {
  for (const path of cleanups) await import("node:fs/promises").then((fs) => fs.rm(path, { recursive: true, force: true }));
});

describe("scratch directories", () => {
  test("are stable per repository so a job does not add a new opencode location", async () => {
    const root = tempDir("ghw-scratch-");
    cleanups.push(root);
    const path = scratchPath(root, "devcxl/opencode-github-webhook");
    expect(path).toBe(join(root, "devcxl__opencode-github-webhook"));
    expect(scratchPath(root, "devcxl/opencode-github-webhook")).toBe(path);

    await prepareScratchDir(path, "first job");
    await prepareScratchDir(path, "second job");
    expect(await readFile(join(path, "README.txt"), "utf8")).toContain("second job");
  });
});

describe("workspace provisioning", () => {

  test("clones a cache, fetches the pull ref, checks out a worktree and writes the diff", async () => {
    const { remote, root, headSha } = await makeGitFixture();
    const worktreesRoot = join(root, "worktrees");
    const refsBefore = await projectRefs();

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

    // 工作树里确实有 PR 的内容。
    const checkedOut = await readFile(join(workspace.path, "new-file.ts"), "utf8");
    expect(checkedOut).toContain("added = true");

    // pull ref 落在缓存 clone 里，本仓库没被动过。
    const cacheRefs = await runGitOrThrow(["for-each-ref", "--format=%(refname)", "refs/ghw/"], { cwd: workspace.sourceRepo });
    expect(cacheRefs.stdout).toContain("refs/ghw/pull/1");
    expect(await projectRefs()).toBe(refsBefore);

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
    const { remote, root, clone } = await makeGitFixture();
    const local = clone;
    const refsBefore = await projectRefs();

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

    // 用户的工作副本没被动过：仍在 main 上，工作区干净。
    const branch = (await runGitOrThrow(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: local })).stdout.trim();
    expect(branch).toBe("main");
    const status = (await runGitOrThrow(["status", "--porcelain"], { cwd: local })).stdout.trim();
    expect(status).toBe("");

    // ref 落在了配置的本地 clone 里，而不是本仓库。
    const localRefs = await runGitOrThrow(["for-each-ref", "--format=%(refname)", "refs/ghw/"], { cwd: local });
    expect(localRefs.stdout).toContain("refs/ghw/pull/1");
    expect(await projectRefs()).toBe(refsBefore);

    await removeWorkspace(workspace, logger);
  });

  test("truncates a diff that exceeds the limit", async () => {
    const { remote, root, clone } = await makeGitFixture();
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
    const { remote, root, clone } = await makeGitFixture();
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
