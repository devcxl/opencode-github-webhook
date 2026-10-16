import type { Logger } from "../log.ts";

export interface TestRunResult {
  command: string;
  exitCode: number;
  durationMs: number;
  /** Last lines of combined output: enough to see why it failed without holding a whole log. */
  outputTail: string;
  timedOut: boolean;
}

/**
 * Environment variables that must never reach a command that runs repository code.
 *
 * The configured test command is ours, but it usually calls the project's own test runner, i.e.
 * code from the branch under construction. Leaving the daemon's credentials in the environment
 * would hand them to whatever that code decides to do.
 */
export function scrubbedEnvironment(
  env: NodeJS.ProcessEnv,
  options: { deny?: readonly string[] } = {},
): Record<string, string> {
  const deny = new Set([
    "GHW_GITHUB_TOKEN",
    "GHW_WEBHOOK_SECRET",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    ...(options.deny ?? []),
  ]);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (deny.has(key)) continue;
    // Anything that smells like a credential this daemon holds is dropped as well.
    if (/^(GHW_|GITHUB_|GH_)/.test(key) && /(TOKEN|SECRET|KEY|PASSWORD)/.test(key)) continue;
    out[key] = value;
  }
  return out;
}

const MAX_TAIL_CHARS = 4000;

/**
 * Run the repository's configured test command in the worktree and report its **real** exit code.
 *
 * The numbers in a pull request body are evidence, so they come from this process rather than from
 * what the agent said about its own work (design §7 W3, ADR 0002).
 */
export async function runTestCommand(input: {
  command: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  logger?: Logger;
}): Promise<TestRunResult> {
  const started = Date.now();
  const timeoutMs = input.timeoutMs ?? 10 * 60 * 1000;
  input.logger?.info("running the configured test command", { command: input.command, cwd: input.cwd });

  const child = Bun.spawn(["bash", "-lc", input.command], {
    cwd: input.cwd,
    env: input.env,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const combined = `${stdout}${stderr ? `\n${stderr}` : ""}`;
    return {
      command: input.command,
      exitCode: timedOut ? 124 : exitCode,
      durationMs: Date.now() - started,
      outputTail: combined.slice(-MAX_TAIL_CHARS),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
  }
}
