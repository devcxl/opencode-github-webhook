import type { Logger } from "../log.ts";

/**
 * 在 worktree 里跑仓库配置的测试命令：跑之前先脱敏环境变量，退出码取真实值
 * （design §7 W3、ADR 0002）。
 */

/** 一次测试命令的执行结果。 */
export interface TestRunResult {
  command: string;
  exitCode: number;
  durationMs: number;
  /** 合并输出的最后几行：够看出为什么失败，又不用留存整份日志。 */
  outputTail: string;
  timedOut: boolean;
}

/**
 * 绝不能传进"会跑仓库代码的命令"的环境变量。
 *
 * 配置的测试命令是我们写的，但它通常会去调用项目自己的测试运行器，也就是在被构造的那个分支上的
 * 代码。把 daemon 的凭据留在环境里，等于把它们交给那段代码随意处置。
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
    // 只要看起来像本 daemon 持有的凭据，一并丢掉。
    if (/^(GHW_|GITHUB_|GH_)/.test(key) && /(TOKEN|SECRET|KEY|PASSWORD)/.test(key)) continue;
    out[key] = value;
  }
  return out;
}

/** 输出尾巴的长度上限，避免把整份日志带进 job 记录。 */
const MAX_TAIL_CHARS = 4000;

/**
 * 在 worktree 里跑仓库配置的测试命令，并报告它的**真实**退出码。
 *
 * pull request 正文里的数字是证据，所以它们来自本进程，而不是 agent 对自己工作的说法
 * （design §7 W3、ADR 0002）。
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
  input.logger?.info("工作区：正在运行配置的测试命令", { command: input.command, cwd: input.cwd });

  const child = Bun.spawn(["bash", "-lc", input.command], {
    cwd: input.cwd,
    env: input.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  input.logger?.debug("工作区：测试命令已启动", { command: input.command, cwd: input.cwd, timeoutMs });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    input.logger?.debug("工作区：测试命令超时，正在终止", { command: input.command, timeoutMs });
    child.kill();
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const combined = `${stdout}${stderr ? `\n${stderr}` : ""}`;
    // 124 沿用 `timeout(1)` 的退出码约定：调用方一眼能区分"超时"和"测试失败"。
    const resolvedExitCode = timedOut ? 124 : exitCode;
    const durationMs = Date.now() - started;
    input.logger?.debug("工作区：测试命令已结束", {
      command: input.command,
      exitCode: resolvedExitCode,
      durationMs,
      timedOut,
      outputChars: combined.length,
    });
    return {
      command: input.command,
      exitCode: resolvedExitCode,
      durationMs,
      outputTail: combined.slice(-MAX_TAIL_CHARS),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
  }
}
