import { spawnSync } from "node:child_process";

/** git 全局参数：无论调用方环境如何，都不执行仓库/用户配置里的 hooks 与 fsmonitor。 */
export const SAFE_GIT_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "commit.gpgsign=false",
  "protocol.file.allow=always",
] as const;

export class GitFailed extends Error {
  constructor(
    readonly args: string[],
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(`git ${args.join(" ")} failed (code=${code}): ${stderr.trim().slice(0, 500)}`);
    this.name = "GitFailed";
  }
}

export interface GitResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface GitOptions {
  cwd: string;
  input?: Buffer | Uint8Array | string;
  /** 附加环境变量；仍会被安全基线覆盖敏感项。 */
  env?: Record<string, string | undefined>;
  /** 允许非 0 退出码而不抛错（默认 false）。 */
  allowFail?: boolean;
  /** 传入 false 时跳过 SAFE_GIT_CONFIG（仅用于测试夹具搭建）。 */
  safeConfig?: boolean;
}

/**
 * 统一 git 环境：不读系统/全局配置、不弹交互、固定 locale。
 * 即使测试故意设置恶意 HOME/GIT_CONFIG_GLOBAL，也会被这里覆盖。
 */
export function gitEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...extra,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/true",
    GIT_PAGER: "cat",
    LC_ALL: "C",
  };
}

export function git(args: string[], opts: GitOptions): GitResult {
  const configArgs =
    opts.safeConfig === false
      ? []
      : SAFE_GIT_CONFIG.flatMap((entry) => ["-c", entry]);
  const res = spawnSync("git", [...configArgs, ...args], {
    cwd: opts.cwd,
    env: gitEnv(opts.env),
    input: opts.input,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  const stdout = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? "");
  const stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? "");
  if (res.status !== 0 && !opts.allowFail) {
    throw new GitFailed(args, res.status, stderr);
  }
  return { code: res.status ?? -1, stdout, stderr };
}

export function gitText(args: string[], opts: GitOptions): string {
  return git(args, opts).stdout.toString("utf8");
}
