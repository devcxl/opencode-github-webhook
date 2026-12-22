/**
 * 可执行演示：沙箱提取补丁 → CAS → 销毁沙箱 → publisher 干净克隆推送；以及拒绝/幂等/中断恢复。
 * 不依赖真实 GitHub 凭据：本地 bare 仓库模拟远端。
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readCas, sha256Hex, writeCas } from "./cas.ts";
import { FaultInjected, preparePatch, publishPatch } from "./flow.ts";
import { git, gitText } from "./git.ts";
import { PatchRejected } from "./policy.ts";

const TMP_BASE = process.env.GHW_POC_TMP ?? "/tmp/opencode";

function say(scope: string, line: string): void {
  console.log(`[${scope}] ${line}`);
}

async function setup() {
  await mkdir(TMP_BASE, { recursive: true });
  const dir = await mkdtemp(join(TMP_BASE, "ghw-demo-"));
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  git(["init", "--quiet", "--bare", "-b", "main", remote], { cwd: dir });
  git(["init", "--quiet", "-b", "main", seed], { cwd: dir });
  await mkdir(join(seed, "src"), { recursive: true });
  await mkdir(join(seed, ".github", "workflows"), { recursive: true });
  await writeFile(join(seed, "README.md"), "# demo\n");
  await writeFile(join(seed, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(join(seed, "src", "old.txt"), "old\n");
  await writeFile(join(seed, ".github", "workflows", "ci.yml"), "name: CI\n");
  git(["add", "-A"], { cwd: seed });
  git(["-c", "user.name=seed", "-c", "user.email=seed@example.com", "commit", "--quiet", "-m", "seed"], {
    cwd: seed,
  });
  git(["remote", "add", "origin", remote], { cwd: seed });
  git(["push", "--quiet", "origin", "main"], { cwd: seed });
  const baseSha = gitText(["rev-parse", "HEAD"], { cwd: seed }).trim();
  const casRoot = join(dir, "cas");
  const workRoot = join(dir, "work");
  const newSandbox = async (name: string) => {
    const sandbox = join(dir, name);
    git(["clone", "--quiet", remote, sandbox], { cwd: dir });
    return sandbox;
  };
  return { dir, remote, seed, baseSha, casRoot, workRoot, newSandbox };
}

async function main(): Promise<void> {
  const fx = await setup();
  try {
    console.log("== 1. 沙箱提取 → CAS → 销毁沙箱 → publisher 推送 ==");
    const sandbox = await fx.newSandbox("sandbox-1");
    await writeFile(join(sandbox, "src", "a.ts"), "export const a = 2;\n");
    await writeFile(join(sandbox, "src", "new.ts"), "export const added = true;\n");
    await rm(join(sandbox, "src", "old.txt"));
    const prepared = await preparePatch({
      sandboxDir: sandbox,
      baseSha: fx.baseSha,
      casRoot: fx.casRoot,
    });
    const bytes = await readCas(fx.casRoot, prepared.digest);
    say("prepare", `digest=${prepared.digest}`);
    say("prepare", `sha256(cas)=${sha256Hex(bytes)} match=${sha256Hex(bytes) === prepared.digest}`);
    say("prepare", `casPath=${prepared.casPath} size=${prepared.size} files=${prepared.files.map((f) => f.path).join(",")}`);
    say("prepare", `casDirEntries=${(await readdir(join(fx.casRoot, "sha256"))).join(",")}`);

    await rm(sandbox, { recursive: true, force: true });
    say("sandbox", `destroyed exists=${existsSync(sandbox)}`);

    const branch = "ghw/issue-70-demo";
    const publishOpts = {
      casRoot: fx.casRoot,
      digest: prepared.digest,
      remote: fx.remote,
      baseSha: fx.baseSha,
      branch,
      message: "feat: publish from CAS",
      workRoot: fx.workRoot,
      log: (line: string) => say("publisher", line),
    };
    const pushed = await publishPatch(publishOpts);
    say("publisher", `result=${JSON.stringify(pushed)}`);
    say("remote", `main=${gitText(["rev-parse", "main"], { cwd: fx.remote }).trim().slice(0, 12)} branch=${gitText(["rev-parse", branch], { cwd: fx.remote }).trim().slice(0, 12)}`);
    say("remote", `new.ts=${JSON.stringify(gitText(["show", `refs/heads/${branch}:src/new.ts`], { cwd: fx.remote }))}`);
    say("remote", `old.txtExists=${git(["cat-file", "-e", `refs/heads/${branch}:src/old.txt`], { cwd: fx.remote, allowFail: true }).code === 0}`);

    console.log("\n== 2. 重复执行（幂等） ==");
    const replay = await publishPatch(publishOpts);
    say("publisher", `replay=${JSON.stringify(replay)} sameCommit=${replay.commit === pushed.commit}`);

    console.log("\n== 3. push 成功后崩溃（faultAfter=push）→ 重跑识别已发布 ==");
    const sandbox2 = await fx.newSandbox("sandbox-2");
    await writeFile(join(sandbox2, "src", "a.ts"), "export const a = 3;\n");
    const p2 = await preparePatch({ sandboxDir: sandbox2, baseSha: fx.baseSha, casRoot: fx.casRoot });
    await rm(sandbox2, { recursive: true, force: true });
    const branch2 = "ghw/issue-70-crash";
    const opts2 = {
      casRoot: fx.casRoot,
      digest: p2.digest,
      remote: fx.remote,
      baseSha: fx.baseSha,
      branch: branch2,
      message: "feat: crash after push",
      workRoot: fx.workRoot,
    };
    try {
      await publishPatch({ ...opts2, faultAfter: "push" });
    } catch (err) {
      if (err instanceof FaultInjected) say("crash", `caught=${err.name} stage=${err.stage}`);
      else throw err;
    }
    say("crash", `remoteBranchExists=${git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch2}`], { cwd: fx.remote, allowFail: true }).code === 0}`);
    const recovered = await publishPatch(opts2);
    say("crash", `recovery=${recovered.status} commit=${recovered.commit.slice(0, 12)}`);

    console.log("\n== 4. 沙箱侧恶意改动被拒绝（不写入 CAS） ==");
    for (const [name, apply] of [
      ["symlink", async (s: string) => symlink("/etc/passwd", join(s, "leak.txt"))],
      [
        "protected workflow",
        async (s: string) => writeFile(join(s, ".github", "workflows", "release.yml"), "on: push\n"),
      ],
    ] as const) {
      const s = await fx.newSandbox(`sandbox-evil-${name.replace(/\s+/g, "-")}`);
      await apply(s);
      try {
        await preparePatch({ sandboxDir: s, baseSha: fx.baseSha, casRoot: fx.casRoot });
        say("reject", `${name}: UNEXPECTEDLY ACCEPTED`);
      } catch (err) {
        if (err instanceof PatchRejected) say("reject", `${name}: reason=${err.reason} msg=${err.message}`);
        else throw err;
      }
    }

    console.log("\n== 5. CAS 中被投毒的 symlink 补丁被 publisher 拒绝 ==");
    const crafted = [
      "diff --git a/link b/link",
      "new file mode 120000",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/link",
      "@@ -0,0 +1 @@",
      "+/etc/passwd",
      "",
    ].join("\n");
    const entry = await writeCas(fx.casRoot, Buffer.from(crafted, "utf8"));
    try {
      await publishPatch({
        casRoot: fx.casRoot,
        digest: entry.digest,
        remote: fx.remote,
        baseSha: fx.baseSha,
        branch: "ghw/issue-70-evil-symlink",
        message: "x",
        workRoot: fx.workRoot,
      });
      say("reject", "crafted symlink: UNEXPECTEDLY ACCEPTED");
    } catch (err) {
      if (err instanceof PatchRejected) say("reject", `crafted symlink: reason=${err.reason}`);
      else throw err;
    }
    say("remote", `heads=${gitText(["for-each-ref", "--format=%(refname:short)", "refs/heads"], { cwd: fx.remote }).trim().split("\n").join(",")}`);
    say("cleanup", `workRootEntries=${(await readdir(fx.workRoot)).length}`);
  } finally {
    await rm(fx.dir, { recursive: true, force: true });
  }
}

await main();
