import type { Logger } from "../log.ts";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitOptions {
  /**
   * Required on purpose: a missing cwd made git run inside whatever directory the caller happened
   * to be in (the live acceptance run failed on exactly this, and a unit test masked it).
   */
  cwd: string;
  timeoutMs?: number;
  /** Bearer token for private repositories; injected per invocation, never written to config. */
  token?: string;
  logger?: Logger;
}

/** Args are logged with the credential header redacted so a token can never reach a log line. */
function redact(args: readonly string[]): string[] {
  return args.map((arg) => (arg.toLowerCase().startsWith("http.extraheader=") ? "http.extraheader=<redacted>" : arg));
}

export function gitArgs(args: readonly string[], token?: string): string[] {
  const prefix = ["-c", "core.hooksPath=/dev/null"];
  if (!token) return [...prefix, ...args];
  // Token travels as a one-shot header: it stays out of the remote URL and out of .git/config.
  // GitHub's git endpoints reject `Authorization: Bearer <pat>` with "invalid credentials"; they
  // accept Basic with the token as the password of the x-access-token user (verified by probe).
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return [...prefix, "-c", `http.extraheader=Authorization: Basic ${basic}`, ...args];
}

export async function runGit(args: readonly string[], options: GitOptions): Promise<GitResult> {
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
  const argv = gitArgs(args, options.token);
  options.logger?.debug("git", { args: redact(argv), cwd: options.cwd });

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

export async function runGitOrThrow(args: readonly string[], options: GitOptions): Promise<GitResult> {
  const result = await runGit(args, options);
  if (result.code !== 0) {
    throw new Error(`git ${redact(args).join(" ")} failed with ${result.code}: ${result.stderr.trim().slice(0, 400)}`);
  }
  return result;
}
