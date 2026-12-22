import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readCas, writeCas, type CasEntry } from "./cas.ts";
import { GitFailed, git, gitText } from "./git.ts";
import {
  PatchRejected,
  parseRawDiff,
  validatePatch,
  validateTreeEntries,
  type PatchFile,
  type PatchPolicy,
  type RawTreeEntry,
} from "./policy.ts";

export class PublishError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PublishError";
  }
}

export class FaultInjected extends Error {
  readonly code = "fault-injected";
  constructor(readonly stage: string) {
    super(`injected fault after ${stage}`);
    this.name = "FaultInjected";
  }
}

/** 沙箱侧：git add -A + git diff --binary <baseSha>，包含新增文件（及二进制/模式变化）。 */
export async function extractPatch(
  sandboxDir: string,
  baseSha: string,
): Promise<{ patch: Buffer; rawEntries: RawTreeEntry[] }> {
  git(["add", "-A"], { cwd: sandboxDir });
  const raw = git(
    ["diff", "--raw", "-z", "--no-renames", "--no-color", "--no-ext-diff", baseSha],
    { cwd: sandboxDir },
  ).stdout;
  const patch = git(
    [
      "diff",
      "--binary",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "--full-index",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      baseSha,
    ],
    { cwd: sandboxDir },
  ).stdout;
  return { patch, rawEntries: parseRawDiff(raw) };
}

export interface PreparedPatch {
  digest: string;
  size: number;
  casPath: string;
  baseSha: string;
  files: PatchFile[];
}

/**
 * publish 准备阶段：提取 → 校验 → 写入 CAS。
 * 校验失败不会写入任何制品；只有写 CAS 成功后才允许清理沙箱。
 */
export async function preparePatch(params: {
  sandboxDir: string;
  baseSha: string;
  casRoot: string;
  policy?: PatchPolicy;
}): Promise<PreparedPatch> {
  const { patch, rawEntries } = await extractPatch(params.sandboxDir, params.baseSha);
  const files = validatePatch(patch, params.policy ?? {});
  validateTreeEntries(rawEntries, params.policy ?? {});
  const rawPaths = [...new Set(rawEntries.map((e) => e.path))].sort();
  const patchPaths = [...new Set(files.map((f) => f.path))].sort();
  if (JSON.stringify(rawPaths) !== JSON.stringify(patchPaths)) {
    throw new PatchRejected(
      "raw-mismatch",
      `raw diff paths [${rawPaths.join(", ")}] differ from patch paths [${patchPaths.join(", ")}]`,
    );
  }
  const entry: CasEntry = await writeCas(params.casRoot, patch);
  return {
    digest: entry.digest,
    size: entry.size,
    casPath: entry.path,
    baseSha: params.baseSha,
    files,
  };
}

export function validateBranchName(branch: string): string {
  const ok =
    /^ghw\/[a-z0-9][a-z0-9._/-]{0,120}$/.test(branch) &&
    !branch.includes("..") &&
    !branch.includes("//") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".") &&
    !branch.includes("@{") &&
    !branch.split("/").some((seg) => seg.endsWith(".lock") || seg === "." || seg === "..");
  if (!ok) throw new PublishError("invalid-branch", `unsafe branch name: ${branch}`);
  return branch;
}

function pathSetKey(paths: string[]): string {
  return [...new Set(paths)].sort().join("\u0000");
}

export interface PublishOptions {
  casRoot: string;
  digest: string;
  remote: string;
  baseSha: string;
  branch: string;
  message: string;
  workRoot: string;
  policy?: PatchPolicy;
  author?: { name: string; email: string };
  /** 故障注入点：模拟在这些阶段后进程被杀（用于验证中断恢复）。 */
  faultAfter?: "apply" | "commit" | "push";
  log?: (line: string) => void;
}

export interface PublishResult {
  status: "pushed" | "already-published";
  branch: string;
  commit: string;
  digest: string;
}

/**
 * publisher：从 CAS 取补丁 → 在 daemon 侧干净克隆里应用到 base → 校验生成树 → 提交 → 普通 push（绝不 force）。
 * 幂等：远端分支已存在且树一致 → already-published；树不一致 → branch-conflict（不覆盖）。
 */
export async function publishPatch(opts: PublishOptions): Promise<PublishResult> {
  const log = opts.log ?? (() => {});
  const policy = opts.policy ?? {};
  const author = opts.author ?? { name: "ghw-bot", email: "ghw-bot@users.noreply.github.com" };

  validateBranchName(opts.branch);
  if (!/^[0-9a-f]{7,64}$/.test(opts.baseSha)) {
    throw new PublishError("invalid-base", `baseSha is not a commit id: ${opts.baseSha}`);
  }
  if (opts.remote.startsWith("-")) {
    throw new PublishError("invalid-remote", "remote must not start with '-'");
  }

  // 1) 取制品并校验哈希 + 补丁策略（失败不碰克隆/远端）
  const patch = await readCas(opts.casRoot, opts.digest);
  const patchFiles = validatePatch(patch, policy);
  log(`cas verified digest=${opts.digest} bytes=${patch.length} files=${patchFiles.length}`);

  await mkdir(opts.workRoot, { recursive: true, mode: 0o700 });
  const workDir = await mkdtemp(join(opts.workRoot, "publish-"));
  const cloneDir = join(workDir, "repo");
  const patchFile = join(workDir, "change.patch");
  try {
    await writeFile(patchFile, patch, { mode: 0o600 });

    // 2) 干净克隆（不读模板 hooks，不受调用方 git 配置影响）
    git(["clone", "--no-hardlinks", "--quiet", "--template=", "--", opts.remote, cloneDir], {
      cwd: workDir,
    });
    try {
      git(["checkout", "--quiet", "--detach", opts.baseSha], { cwd: cloneDir });
    } catch (err) {
      if (err instanceof GitFailed) {
        throw new PublishError("base-unavailable", `base ${opts.baseSha} not found in remote`);
      }
      throw err;
    }
    log(`clone ready base=${opts.baseSha.slice(0, 12)}`);

    // 3) 应用补丁到 index（git apply 默认拒绝越界路径；前置策略已先拒绝）
    try {
      git(["apply", "--index", "--whitespace=nowarn", patchFile], { cwd: cloneDir });
    } catch (err) {
      if (err instanceof GitFailed) {
        throw new PublishError("patch-apply-failed", `patch does not apply cleanly to base: ${err.stderr.trim().slice(0, 300)}`);
      }
      throw err;
    }
    if (opts.faultAfter === "apply") throw new FaultInjected("apply");

    // 4) 以 git 自己解析出的树为准再校验一遍（防补丁解析器被绕过）
    const raw = git(
      ["diff", "--cached", "--raw", "-z", "--no-renames", opts.baseSha],
      { cwd: cloneDir },
    ).stdout;
    const entries = parseRawDiff(raw);
    validateTreeEntries(entries, policy);
    if (pathSetKey(entries.map((e) => e.path)) !== pathSetKey(patchFiles.map((f) => f.path))) {
      throw new PublishError("tree-mismatch", "applied tree changed paths not present in validated patch");
    }
    for (const entry of entries) {
      const file = patchFiles.find((f) => f.path === entry.path);
      if (file?.newMode && entry.newMode !== file.newMode) {
        throw new PublishError("tree-mismatch", `mode mismatch for ${entry.path}`);
      }
      if (entry.status === "A" && file && !file.newMode) {
        throw new PublishError("tree-mismatch", `unexpected added file ${entry.path}`);
      }
    }
    const expectedTree = gitText(["write-tree"], { cwd: cloneDir }).trim();
    log(`applied entries=${entries.length} tree=${expectedTree.slice(0, 12)}`);

    // 5) 幂等 / 冲突检查：远端分支已存在时，树一致则复用，分叉则拒绝
    const lsRemote = gitText(
      ["ls-remote", "--heads", "origin", `refs/heads/${opts.branch}`],
      { cwd: cloneDir },
    ).trim();
    if (lsRemote.length > 0) {
      const remoteSha = lsRemote.split(/\s+/)[0]!;
      git(["fetch", "--quiet", "origin", `refs/heads/${opts.branch}`], { cwd: cloneDir });
      const remoteTree = gitText(["rev-parse", "FETCH_HEAD^{tree}"], { cwd: cloneDir }).trim();
      if (remoteTree === expectedTree) {
        log(`already-published branch=${opts.branch} commit=${remoteSha.slice(0, 12)}`);
        return { status: "already-published", branch: opts.branch, commit: remoteSha, digest: opts.digest };
      }
      throw new PublishError(
        "branch-conflict",
        `remote branch ${opts.branch} already exists with different content (${remoteSha.slice(0, 12)})`,
      );
    }

    // 6) 由 daemon 生成提交并普通推送（无 --force / 无 +refspec）
    git(
      [
        "-c", `user.name=${author.name}`,
        "-c", `user.email=${author.email}`,
        "commit",
        "--quiet",
        "--no-verify",
        "-m", opts.message,
      ],
      { cwd: cloneDir },
    );
    if (opts.faultAfter === "commit") throw new FaultInjected("commit");
    const commit = gitText(["rev-parse", "HEAD"], { cwd: cloneDir }).trim();
    log(`committed commit=${commit.slice(0, 12)}`);

    try {
      git(
        ["push", "--porcelain", "--no-verify", "origin", `HEAD:refs/heads/${opts.branch}`],
        { cwd: cloneDir },
      );
    } catch (err) {
      if (err instanceof GitFailed) {
        throw new PublishError("push-failed", err.stderr.trim().slice(0, 300) || "git push failed");
      }
      throw err;
    }
    if (opts.faultAfter === "push") throw new FaultInjected("push");
    log(`pushed branch=${opts.branch} commit=${commit.slice(0, 12)}`);
    return { status: "pushed", branch: opts.branch, commit, digest: opts.digest };
  } finally {
    // cleanup 幂等：无论成功/失败/中断都删掉临时克隆
    await rm(workDir, { recursive: true, force: true });
  }
}
