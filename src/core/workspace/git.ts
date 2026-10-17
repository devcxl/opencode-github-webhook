import type { Logger } from "../log.ts";

/**
 * git 命令的统一入口：参数拼装、token 注入、超时，以及日志里的凭据脱敏。
 * 这里不做业务判断——供给、推送、收尾各自的策略在调用方（provision / push / branch）。
 */

/** 一次 git 调用的原始结果；是否把非零退出当错误由调用方决定。 */
export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 运行 git 的选项。 */
export interface GitOptions {
  /**
   * 刻意设为必填：缺 cwd 时 git 会在调用者碰巧所在的目录里跑（真机验收正是栽在这上面，
   * 而一个单测把它掩盖过去了）。
   */
  cwd: string;
  timeoutMs?: number;
  /** 私有仓库用的 Bearer token；每次调用注入，绝不写进配置。 */
  token?: string;
  logger?: Logger;
}

/** 打日志时先脱敏参数里的凭据头，token 就不会出现在日志行里。 */
function redact(args: readonly string[]): string[] {
  return args.map((arg) => (arg.toLowerCase().startsWith("http.extraheader=") ? "http.extraheader=<redacted>" : arg));
}

/** 在用户参数前拼上固定前缀：禁掉仓库自带的 hooks；带 token 时再注入一次性 Authorization 头。 */
export function gitArgs(args: readonly string[], token?: string): string[] {
  const prefix = ["-c", "core.hooksPath=/dev/null"];
  if (!token) return [...prefix, ...args];
  // token 以一次性 header 的形式传递：既不进 remote URL，也不进 .git/config。
  // GitHub 的 git 端点会以 "invalid credentials" 拒绝 `Authorization: Bearer <pat>`；它接受
  // Basic，把 token 当作 x-access-token 用户的密码（已实测确认）。
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return [...prefix, "-c", `http.extraheader=Authorization: Basic ${basic}`, ...args];
}

/**
 * 跑一条 git 命令，默认 10 分钟超时；超时直接 kill，结果仍按退出码返回（本函数不抛错）。
 */
export async function runGit(args: readonly string[], options: GitOptions): Promise<GitResult> {
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
  const argv = gitArgs(args, options.token);
  options.logger?.debug("git", { args: redact(argv), cwd: options.cwd });

  // 无人值守：关掉一切凭据交互，缺 token 时宁可失败也不挂起等输入。
  const child = Bun.spawn(["git", ...argv], {
    cwd: options.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/true" },
  });

  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 非零退出即抛错；错误信息里带脱敏后的参数与 stderr 尾部（截 400 字符），够定位又不刷屏。
 */
export async function runGitOrThrow(args: readonly string[], options: GitOptions): Promise<GitResult> {
  const result = await runGit(args, options);
  if (result.code !== 0) {
    throw new Error(`git ${redact(args).join(" ")} failed with ${result.code}: ${result.stderr.trim().slice(0, 400)}`);
  }
  return result;
}
