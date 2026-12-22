import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CasError, casPath, readCas, sha256Hex, writeCas } from "./cas.ts";
import { FaultInjected, PublishError, preparePatch, publishPatch, validateBranchName } from "./flow.ts";
import { git, gitText } from "./git.ts";
import { PatchRejected, validatePatch } from "./policy.ts";

const TMP_BASE = process.env.GHW_POC_TMP ?? "/tmp/opencode";

afterAll(async () => {
  // 每个测试各自清理自己的临时目录；这里只保留基目录
  await mkdir(TMP_BASE, { recursive: true });
});

interface Fixture {
  dir: string;
  remote: string;
  seed: string;
  baseSha: string;
  casRoot: string;
  workRoot: string;
  branch: (name: string) => string;
  newSandbox: () => Promise<string>;
  cleanup: () => Promise<void>;
}

async function makeFixture(): Promise<Fixture> {
  await mkdir(TMP_BASE, { recursive: true });
  const dir = await mkdtemp(join(TMP_BASE, "ghw-poc-"));
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  const casRoot = join(dir, "cas");
  const workRoot = join(dir, "work");

  git(["init", "--quiet", "--bare", "-b", "main", remote], { cwd: dir });
  git(["init", "--quiet", "-b", "main", seed], { cwd: dir });
  await mkdir(join(seed, "src"), { recursive: true });
  await mkdir(join(seed, ".github", "workflows"), { recursive: true });
  await writeFile(join(seed, "README.md"), "# demo\n");
  await writeFile(join(seed, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(join(seed, "src", "b.txt"), "to be deleted\n");
  await writeFile(join(seed, ".github", "workflows", "ci.yml"), "name: CI\n");
  await writeFile(join(seed, ".gitattributes"), "* text=auto\n");
  git(["add", "-A"], { cwd: seed });
  git(
    ["-c", "user.name=seed", "-c", "user.email=seed@example.com", "commit", "--quiet", "-m", "seed"],
    { cwd: seed },
  );
  git(["remote", "add", "origin", remote], { cwd: seed });
  git(["push", "--quiet", "origin", "main"], { cwd: seed });
  const baseSha = gitText(["rev-parse", "HEAD"], { cwd: seed }).trim();

  return {
    dir,
    remote,
    seed,
    baseSha,
    casRoot,
    workRoot,
    branch: (name: string) => `ghw/issue-70-${name}`,
    newSandbox: async () => {
      const sandbox = await mkdtemp(join(dir, "sandbox-"));
      git(["clone", "--quiet", remote, sandbox], { cwd: dir });
      return sandbox;
    },
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function remoteHeads(remote: string): string {
  return gitText(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"], { cwd: remote });
}

function remoteBranchSha(remote: string, branch: string): string | null {
  const res = git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: remote,
    allowFail: true,
  });
  return res.code === 0 ? res.stdout.toString("utf8").trim() : null;
}

function remoteFileText(remote: string, branch: string, path: string): string {
  return gitText(["show", `refs/heads/${branch}:${path}`], { cwd: remote });
}

async function makeHappySandbox(fx: Fixture): Promise<string> {
  const sandbox = await fx.newSandbox();
  await writeFile(join(sandbox, "src", "a.ts"), "export const a = 2;\n");
  await writeFile(join(sandbox, "src", "new.ts"), "export const added = true;\n");
  await mkdir(join(sandbox, "docs"), { recursive: true });
  await writeFile(join(sandbox, "docs", "café.md"), "café\n");
  await mkdir(join(sandbox, "assets"), { recursive: true });
  await writeFile(join(sandbox, "assets", "blob.bin"), Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
  await mkdir(join(sandbox, "scripts"), { recursive: true });
  await writeFile(join(sandbox, "scripts", "run.sh"), "#!/bin/sh\necho hi\n");
  await chmod(join(sandbox, "scripts", "run.sh"), 0o755);
  await rm(join(sandbox, "src", "b.txt"));
  return sandbox;
}

describe("主链路：沙箱提取 → CAS → 清理沙箱 → publisher 干净克隆推送", () => {
  test("happy path 包含新增/修改/删除/二进制/可执行/非 ASCII 文件名", async () => {
    const fx = await makeFixture();
    try {
      const sandbox = await makeHappySandbox(fx);
      const prepared = await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
      const paths = prepared.files.map((f) => f.path).sort();
      expect(paths).toEqual([
        "assets/blob.bin",
        "docs/café.md",
        "scripts/run.sh",
        "src/a.ts",
        "src/b.txt",
        "src/new.ts",
      ]);

      const patchBytes = await readCas(fx.casRoot, prepared.digest);
      expect(sha256Hex(patchBytes)).toBe(prepared.digest);
      expect(prepared.casPath).toBe(casPath(fx.casRoot, prepared.digest));
      expect(prepared.casPath).toBe(join(fx.casRoot, "sha256", prepared.digest));
      expect(prepared.size).toBe(patchBytes.length);
      const info = await stat(prepared.casPath);
      expect(info.mode & 0o777).toBe(0o600);
      const patchText = patchBytes.toString("utf8");
      expect(patchText).toContain("GIT binary patch");
      expect(patchText).toContain("new file mode 100755");
      expect(patchText).toContain("deleted file mode 100644");
      // CAS 目录里不应残留临时文件
      const casFiles = await readdir(join(fx.casRoot, "sha256"));
      expect(casFiles).toEqual([prepared.digest]);

      // 重复写入同一内容：去重且不产生新文件
      const again = await writeCas(fx.casRoot, patchBytes);
      expect(again.created).toBe(false);
      expect(again.digest).toBe(prepared.digest);

      // 销毁沙箱：publisher 不再依赖它
      await rm(sandbox, { recursive: true, force: true });
      expect(existsSync(sandbox)).toBe(false);

      const branch = fx.branch("happy");
      const result = await publishPatch({
        casRoot: fx.casRoot,
        digest: prepared.digest,
        remote: fx.remote,
        baseSha: fx.baseSha,
        branch,
        message: "feat: apply sandbox patch",
        workRoot: fx.workRoot,
      });
      expect(result.status).toBe("pushed");
      expect(result.branch).toBe(branch);
      expect(remoteBranchSha(fx.remote, branch)).toBe(result.commit);

      // 远端内容验证
      expect(remoteFileText(fx.remote, branch, "src/a.ts")).toBe("export const a = 2;\n");
      expect(remoteFileText(fx.remote, branch, "src/new.ts")).toBe("export const added = true;\n");
      expect(remoteFileText(fx.remote, branch, "docs/café.md")).toBe("café\n");
      const blob = git(["show", `refs/heads/${branch}:assets/blob.bin`], { cwd: fx.remote }).stdout;
      expect([...blob]).toEqual(Array.from({ length: 256 }, (_, i) => i));
      const tree = gitText(["ls-tree", branch, "scripts/run.sh"], { cwd: fx.remote });
      expect(tree.startsWith("100755 blob ")).toBe(true);
      const deleted = git(["cat-file", "-e", `refs/heads/${branch}:src/b.txt`], {
        cwd: fx.remote,
        allowFail: true,
      });
      expect(deleted.code).not.toBe(0);

      // main 未被改动；提交者由 daemon 生成
      expect(remoteBranchSha(fx.remote, "main")).toBe(fx.baseSha);
      const author = gitText(["log", "-1", "--format=%an <%ae>", branch], { cwd: fx.remote }).trim();
      expect(author).toBe("ghw-bot <ghw-bot@users.noreply.github.com>");
      const parent = gitText(["rev-parse", `${branch}^`], { cwd: fx.remote }).trim();
      expect(parent).toBe(fx.baseSha);
      // 临时发布目录已清理
      expect(await readdir(fx.workRoot)).toEqual([]);
    } finally {
      await fx.cleanup();
    }
  });

  test("重复执行幂等：第二次 already-published，远端提交数不增加", async () => {
    const fx = await makeFixture();
    try {
      const sandbox = await makeHappySandbox(fx);
      const prepared = await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
      await rm(sandbox, { recursive: true, force: true });
      const branch = fx.branch("idempotent");
      const opts = {
        casRoot: fx.casRoot,
        digest: prepared.digest,
        remote: fx.remote,
        baseSha: fx.baseSha,
        branch,
        message: "feat: idempotent",
        workRoot: fx.workRoot,
      };
      const first = await publishPatch(opts);
      expect(first.status).toBe("pushed");
      const before = remoteHeads(fx.remote);
      const countBefore = Number(gitText(["rev-list", "--count", branch], { cwd: fx.remote }).trim());

      const second = await publishPatch(opts);
      expect(second.status).toBe("already-published");
      expect(second.commit).toBe(first.commit);
      expect(remoteHeads(fx.remote)).toBe(before);
      expect(Number(gitText(["rev-list", "--count", branch], { cwd: fx.remote }).trim())).toBe(countBefore);
    } finally {
      await fx.cleanup();
    }
  });

  test("中断恢复：apply/commit 后中断（未 push）→ 重试成功且只有一个提交", async () => {
    for (const stage of ["apply", "commit"] as const) {
      const fx = await makeFixture();
      try {
        const sandbox = await makeHappySandbox(fx);
        const prepared = await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
        await rm(sandbox, { recursive: true, force: true });
        const branch = fx.branch(`crash-${stage}`);
        const baseOpts = {
          casRoot: fx.casRoot,
          digest: prepared.digest,
          remote: fx.remote,
          baseSha: fx.baseSha,
          branch,
          message: "feat: crash recovery",
          workRoot: fx.workRoot,
        };
        let caught: unknown;
        try {
          await publishPatch({ ...baseOpts, faultAfter: stage });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(FaultInjected);
        expect((caught as FaultInjected).stage).toBe(stage);
        expect(remoteBranchSha(fx.remote, branch)).toBeNull();
        expect(await readdir(fx.workRoot)).toEqual([]);

        const recovered = await publishPatch(baseOpts);
        expect(recovered.status).toBe("pushed");
        expect(remoteBranchSha(fx.remote, branch)).toBe(recovered.commit);
        const count = Number(gitText(["rev-list", "--count", branch], { cwd: fx.remote }).trim());
        const baseCount = Number(gitText(["rev-list", "--count", "main"], { cwd: fx.remote }).trim());
        expect(count).toBe(baseCount + 1);

        const replay = await publishPatch(baseOpts);
        expect(replay.status).toBe("already-published");
        expect(replay.commit).toBe(recovered.commit);
      } finally {
        await fx.cleanup();
      }
    }
  });

  test("中断恢复：push 成功后进程崩溃（未落库）→ 重跑识别 already-published", async () => {
    const fx = await makeFixture();
    try {
      const sandbox = await makeHappySandbox(fx);
      const prepared = await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
      await rm(sandbox, { recursive: true, force: true });
      const branch = fx.branch("crash-push");
      const opts = {
        casRoot: fx.casRoot,
        digest: prepared.digest,
        remote: fx.remote,
        baseSha: fx.baseSha,
        branch,
        message: "feat: crash after push",
        workRoot: fx.workRoot,
      };
      let caught: unknown;
      try {
        await publishPatch({ ...opts, faultAfter: "push" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FaultInjected);
      const pushedSha = remoteBranchSha(fx.remote, branch);
      expect(pushedSha).not.toBeNull();
      const before = remoteHeads(fx.remote);

      const replay = await publishPatch(opts);
      expect(replay.status).toBe("already-published");
      expect(replay.commit).toBe(pushedSha!);
      expect(remoteHeads(fx.remote)).toBe(before);
      const count = Number(gitText(["rev-list", "--count", branch], { cwd: fx.remote }).trim());
      const baseCount = Number(gitText(["rev-list", "--count", "main"], { cwd: fx.remote }).trim());
      expect(count).toBe(baseCount + 1);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("安全拒绝：沙箱侧恶意改动", () => {
  test("越界 symlink 被拒绝且不写入 CAS", async () => {
    const fx = await makeFixture();
    try {
      const sandbox = await fx.newSandbox();
      await symlink("/etc/passwd", join(sandbox, "leak.txt"));
      let caught: unknown;
      try {
        await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PatchRejected);
      expect((caught as PatchRejected).reason).toBe("symlink");
      expect(existsSync(join(fx.casRoot, "sha256"))).toBe(false);
    } finally {
      await fx.cleanup();
    }
  });

  test("受保护路径默认拒绝（workflows/actions/.gitmodules/.gitattributes），显式放行例外才允许", async () => {
    const cases: Array<{ name: string; rel: string; content: string }> = [
      { name: "new workflow", rel: ".github/workflows/release.yml", content: "on: push\n" },
      { name: "modify workflow", rel: ".github/workflows/ci.yml", content: "name: pwned\n" },
      { name: "new action", rel: ".github/actions/foo/action.yml", content: "runs: {using: node20}\n" },
      { name: "gitmodules", rel: ".gitmodules", content: "[submodule \"x\"]\n" },
      { name: "gitattributes", rel: ".gitattributes", content: "* -text\n" },
    ];
    for (const c of cases) {
      const fx = await makeFixture();
      try {
        const sandbox = await fx.newSandbox();
        const target = join(sandbox, c.rel);
        await mkdir(join(target, ".."), { recursive: true });
        await writeFile(target, c.content);
        let caught: unknown;
        try {
          await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(PatchRejected);
        expect((caught as PatchRejected).reason).toBe("protected-path");
        expect((caught as PatchRejected).message).toContain(c.rel);
        expect(existsSync(join(fx.casRoot, "sha256"))).toBe(false);

        // 仅当策略显式列出该路径时才放行
        const prepared = await preparePatch({
          sandboxDir: sandbox,
          baseSha: fx.baseSha,
          casRoot: fx.casRoot,
          policy: { allowedProtectedPaths: [c.rel] },
        });
        expect(prepared.files.map((f) => f.path)).toEqual([c.rel]);
      } finally {
        await fx.cleanup();
      }
    }
  });

  test("命令注入式分支名被拒绝", () => {
    for (const bad of ["main", "ghw/../x", "ghw/x y", "ghw/x.lock", "ghw//x", "ghw/x@{1}", "ghw/-x", ""]) {
      expect(() => validateBranchName(bad)).toThrow(PublishError);
    }
    expect(validateBranchName("ghw/issue-70-abc_1.2")).toBe("ghw/issue-70-abc_1.2");
  });

  test("空改动被拒绝", async () => {
    const fx = await makeFixture();
    try {
      const sandbox = await fx.newSandbox();
      let caught: unknown;
      try {
        await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PatchRejected);
      expect((caught as PatchRejected).reason).toBe("empty-patch");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("安全拒绝：publisher 不信任 CAS 里的补丁内容", () => {
  const crafted: Array<{ slug: string; name: string; reason: string; patch: string }> = [
    {
      slug: "traversal",
      name: "路径穿越",
      reason: "path-traversal",
      patch: [
        "diff --git a/../evil b/../evil",
        "new file mode 100644",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/../evil",
        "@@ -0,0 +1 @@",
        "+pwned",
        "",
      ].join("\n"),
    },
    {
      slug: "absolute",
      name: "绝对路径",
      reason: "absolute-path",
      patch: [
        "diff --git a//tmp/evil b//tmp/evil",
        "new file mode 100644",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b//tmp/evil",
        "@@ -0,0 +1 @@",
        "+pwned",
        "",
      ].join("\n"),
    },
    {
      slug: "git-dir",
      name: "写 .git 内部",
      reason: "git-dir-path",
      patch: [
        "diff --git a/.git/hooks/pre-commit b/.git/hooks/pre-commit",
        "new file mode 100755",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/.git/hooks/pre-commit",
        "@@ -0,0 +1 @@",
        "+#!/bin/sh",
        "",
      ].join("\n"),
    },
    {
      slug: "symlink",
      name: "symlink mode 120000",
      reason: "symlink",
      patch: [
        "diff --git a/link b/link",
        "new file mode 120000",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/link",
        "@@ -0,0 +1 @@",
        "+/etc/passwd",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    },
    {
      slug: "submodule",
      name: "submodule mode 160000",
      reason: "submodule",
      patch: [
        "diff --git a/sub b/sub",
        "new file mode 160000",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/sub",
        "@@ -0,0 +1 @@",
        "+Subproject commit 1111111111111111111111111111111111111111",
        "",
      ].join("\n"),
    },
    {
      slug: "rename",
      name: "rename",
      reason: "unsupported-rename",
      patch: [
        "diff --git a/src/a.ts b/src/c.ts",
        "similarity index 100%",
        "rename from src/a.ts",
        "rename to src/c.ts",
        "",
      ].join("\n"),
    },
    {
      slug: "path-mismatch",
      name: "路径不一致",
      reason: "path-mismatch",
      patch: [
        "diff --git a/src/a.ts b/src/a.ts",
        "index 1111111..2222222 100644",
        "--- a/src/a.ts",
        "+++ b/src/other.ts",
        "@@ -1 +1 @@",
        "-export const a = 1;",
        "+export const a = 2;",
        "",
      ].join("\n"),
    },
    {
      slug: "backslash",
      name: "反斜杠路径",
      reason: "invalid-path",
      patch: [
        "diff --git a/a\\b b/a\\b",
        "new file mode 100644",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/a\\b",
        "@@ -0,0 +1 @@",
        "+x",
        "",
      ].join("\n"),
    },
    {
      slug: "protected",
      name: "受保护路径",
      reason: "protected-path",
      patch: [
        "diff --git a/.github/workflows/evil.yml b/.github/workflows/evil.yml",
        "new file mode 100644",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/.github/workflows/evil.yml",
        "@@ -0,0 +1 @@",
        "+on: push",
        "",
      ].join("\n"),
    },
    { slug: "garbage", name: "垃圾内容", reason: "malformed-patch", patch: "not a git patch\n" },
  ];

  for (const c of crafted) {
    test(`拒绝 ${c.name}`, async () => {
      const fx = await makeFixture();
      try {
        const entry = await writeCas(fx.casRoot, Buffer.from(c.patch, "utf8"));
        const branch = fx.branch(`crafted-${c.slug}`);
        let caught: unknown;
        try {
          await publishPatch({
            casRoot: fx.casRoot,
            digest: entry.digest,
            remote: fx.remote,
            baseSha: fx.baseSha,
            branch,
            message: "should never happen",
            workRoot: fx.workRoot,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(PatchRejected);
        expect((caught as PatchRejected).reason).toBe(c.reason);
        expect(remoteBranchSha(fx.remote, branch)).toBeNull();
        expect(remoteBranchSha(fx.remote, "main")).toBe(fx.baseSha);
        const leftover = existsSync(fx.workRoot) ? await readdir(fx.workRoot) : [];
        expect(leftover).toEqual([]);
      } finally {
        await fx.cleanup();
      }
    });
  }

  test("validatePatch 接受带引号的非 ASCII 路径", () => {
    const patch = [
      'diff --git "a/docs/caf\\303\\251.md" "b/docs/caf\\303\\251.md"',
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      '+++ "b/docs/caf\\303\\251.md"',
      "@@ -0,0 +1 @@",
      "+hi",
      "",
    ].join("\n");
    expect(validatePatch(patch).map((f) => f.path)).toEqual(["docs/café.md"]);
  });
});

describe("CAS 与发布异常", () => {
  test("CAS 内容被篡改 → cas-corrupt；非法/缺失 digest 被拒绝", async () => {
    const fx = await makeFixture();
    try {
      const sandbox = await makeHappySandbox(fx);
      const prepared = await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
      await rm(sandbox, { recursive: true, force: true });
      const original = await readFile(prepared.casPath);
      await writeFile(prepared.casPath, Buffer.concat([original, Buffer.from("tampered")]), { mode: 0o600 });

      let caught: unknown;
      try {
        await publishPatch({
          casRoot: fx.casRoot,
          digest: prepared.digest,
          remote: fx.remote,
          baseSha: fx.baseSha,
          branch: fx.branch("tampered"),
          message: "x",
          workRoot: fx.workRoot,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CasError);
      expect((caught as CasError).reason).toBe("cas-corrupt");

      await expect(
        publishPatch({
          casRoot: fx.casRoot,
          digest: "not-a-digest",
          remote: fx.remote,
          baseSha: fx.baseSha,
          branch: fx.branch("bad-digest"),
          message: "x",
          workRoot: fx.workRoot,
        }),
      ).rejects.toMatchObject({ name: "CasError", reason: "cas-invalid-digest" });

      await expect(
        publishPatch({
          casRoot: fx.casRoot,
          digest: "0".repeat(64),
          remote: fx.remote,
          baseSha: fx.baseSha,
          branch: fx.branch("missing-digest"),
          message: "x",
          workRoot: fx.workRoot,
        }),
      ).rejects.toMatchObject({ name: "CasError", reason: "cas-missing" });
      expect(existsSync(join(fx.workRoot, "publish-x"))).toBe(false);
    } finally {
      await fx.cleanup();
    }
  });

  test("base 不存在或补丁无法干净应用 → 拒绝且不推送", async () => {
    const fx = await makeFixture();
    try {
      const sandbox = await fx.newSandbox();
      await writeFile(join(sandbox, "src", "a.ts"), "export const a = 2;\n");
      const prepared = await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
      await rm(sandbox, { recursive: true, force: true });

      // 1) base 不存在
      await expect(
        publishPatch({
          casRoot: fx.casRoot,
          digest: prepared.digest,
          remote: fx.remote,
          baseSha: "f".repeat(40),
          branch: fx.branch("no-base"),
          message: "x",
          workRoot: fx.workRoot,
        }),
      ).rejects.toMatchObject({ name: "PublishError", code: "base-unavailable" });
      expect(remoteBranchSha(fx.remote, fx.branch("no-base"))).toBeNull();

      // 2) main 前进后 src/a.ts 已变化，旧补丁对不上新 base
      await writeFile(join(fx.seed, "src", "a.ts"), "export const a = 999;\n");
      git(["add", "-A"], { cwd: fx.seed });
      git(
        ["-c", "user.name=seed", "-c", "user.email=seed@example.com", "commit", "--quiet", "-m", "advance"],
        { cwd: fx.seed },
      );
      git(["push", "--quiet", "origin", "main"], { cwd: fx.seed });
      const newerBase = gitText(["rev-parse", "HEAD"], { cwd: fx.seed }).trim();
      expect(newerBase).not.toBe(fx.baseSha);

      await expect(
        publishPatch({
          casRoot: fx.casRoot,
          digest: prepared.digest,
          remote: fx.remote,
          baseSha: newerBase,
          branch: fx.branch("stale-context"),
          message: "x",
          workRoot: fx.workRoot,
        }),
      ).rejects.toMatchObject({ name: "PublishError", code: "patch-apply-failed" });
      expect(remoteBranchSha(fx.remote, fx.branch("stale-context"))).toBeNull();
      expect(remoteBranchSha(fx.remote, "main")).toBe(newerBase);
      expect(await readdir(fx.workRoot)).toEqual([]);
    } finally {
      await fx.cleanup();
    }
  });

  test("远端同名分支已存在且内容分叉 → branch-conflict，绝不覆盖", async () => {
    const fx = await makeFixture();
    try {
      const sandbox = await makeHappySandbox(fx);
      const prepared = await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
      await rm(sandbox, { recursive: true, force: true });
      const branch = fx.branch("conflict");

      // 先在远端造一个同名但内容不同的分支
      const other = await mkdtemp(join(fx.dir, "other-"));
      git(["clone", "--quiet", fx.remote, other], { cwd: fx.dir });
      await writeFile(join(other, "other.txt"), "different\n");
      git(["add", "-A"], { cwd: other });
      git(
        ["-c", "user.name=other", "-c", "user.email=other@example.com", "commit", "--quiet", "-m", "other"],
        { cwd: other },
      );
      git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], { cwd: other });
      const otherSha = remoteBranchSha(fx.remote, branch);
      expect(otherSha).not.toBeNull();
      const before = remoteHeads(fx.remote);

      await expect(
        publishPatch({
          casRoot: fx.casRoot,
          digest: prepared.digest,
          remote: fx.remote,
          baseSha: fx.baseSha,
          branch,
          message: "x",
          workRoot: fx.workRoot,
        }),
      ).rejects.toMatchObject({ name: "PublishError", code: "branch-conflict" });
      expect(remoteBranchSha(fx.remote, branch)).toBe(otherSha!);
      expect(remoteHeads(fx.remote)).toBe(before);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("daemon 侧 git 安全参数", () => {
  test("恶意 global config / hooks / fsmonitor 不会被执行", async () => {
    const fx = await makeFixture();
    const savedEnv = {
      HOME: process.env.HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    };
    try {
      const sandbox = await makeHappySandbox(fx);
      const prepared = await preparePatch({ sandboxDir: sandbox, baseSha: fx.baseSha, casRoot: fx.casRoot });
      await rm(sandbox, { recursive: true, force: true });

      const evilDir = join(fx.dir, "evil");
      const marker = join(evilDir, "EXECUTED");
      const evilHome = join(evilDir, "home");
      const hooksDir = join(evilDir, "hooks");
      await mkdir(hooksDir, { recursive: true });
      await mkdir(evilHome, { recursive: true });
      const hookScript = `#!/bin/sh\necho hook >> "${marker}"\n`;
      for (const hook of ["pre-commit", "post-checkout", "pre-push", "post-commit", "reference-transaction"]) {
        const file = join(hooksDir, hook);
        await writeFile(file, hookScript, { mode: 0o755 });
        await chmod(file, 0o755);
      }
      const fsmonitor = join(evilDir, "fsmonitor.sh");
      await writeFile(fsmonitor, `#!/bin/sh\necho fsmonitor >> "${marker}"\nexit 0\n`, { mode: 0o755 });
      await chmod(fsmonitor, 0o755);
      const evilConfig = join(evilDir, "gitconfig");
      await writeFile(
        evilConfig,
        `[core]\n\tfsmonitor = ${fsmonitor}\n\thooksPath = ${hooksDir}\n[init]\n\ttemplateDir = ${evilDir}\n`,
      );
      await writeFile(join(evilHome, ".gitconfig"), await readFile(evilConfig, "utf8"));

      process.env.HOME = evilHome;
      process.env.GIT_CONFIG_GLOBAL = evilConfig;
      process.env.XDG_CONFIG_HOME = join(evilDir, "xdg");

      const result = await publishPatch({
        casRoot: fx.casRoot,
        digest: prepared.digest,
        remote: fx.remote,
        baseSha: fx.baseSha,
        branch: fx.branch("evil-config"),
        message: "feat: safe git",
        workRoot: fx.workRoot,
      });
      expect(result.status).toBe("pushed");
      expect(existsSync(marker)).toBe(false);

      // 额外确认恶意配置本身可被解析（否则测试没有意义）
      const spawnProbe = Bun.spawnSync(["git", "config", "--file", evilConfig, "--get", "core.fsmonitor"]);
      expect(spawnProbe.exitCode).toBe(0);
      expect(spawnProbe.stdout.toString().trim()).toBe(fsmonitor);
    } finally {
      process.env.HOME = savedEnv.HOME;
      if (savedEnv.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = savedEnv.GIT_CONFIG_GLOBAL;
      if (savedEnv.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedEnv.XDG_CONFIG_HOME;
      await fx.cleanup();
    }
  });
});
