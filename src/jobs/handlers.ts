/**
 * 三个 job handler 的装配：把宿主提供的能力（日志、scratch 目录、测试环境、推送）收敛成一份 `JobDeps`。
 *
 * 这些闭包此前在 plugin.ts 里写了一遍（每个 handler 一份、各 6–10 行），而它们描述的是同一件事：
 * 工作树怎么来、目录怎么准备、测试怎么跑。现在只在 `createHandlers` 里描述一次。
 */
import { createReadyHandler } from "./ready.ts";
import { createReviewHandler } from "./review.ts";
import { createTriageHandler } from "./triage.ts";
import type { JobHandler } from "./types.ts";
import type { Publisher } from "./publish.ts";
import { createPublisher } from "./publish.ts";
import type { Config } from "../config.ts";
import type { GitHubClient } from "../github/client.ts";
import type { WriteQueue } from "../github/writeQueue.ts";
import type { Logger } from "../log.ts";
import type { BotSessionRuntime } from "../session/runtime.ts";
import {
  provisionBaseWorkspace,
  provisionWorkspace,
  remoteUrlFor,
  removeWorkspace,
  type Workspace,
} from "../workspace/provision.ts";
import { pushBranch } from "../workspace/push.ts";
import { prepareScratchDir, scratchPath } from "../workspace/scratch.ts";
import { runTestCommand, scrubbedEnvironment } from "../workspace/test-run.ts";
import type { JobDeps, WorkspaceProvider } from "./context.ts";

export interface HandlerHost {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  runtime: BotSessionRuntime;
  logger: Logger;
  /** GitHub token：既是 REST 凭证，也是 push 凭证（只在这一层流转）。 */
  token: string;
  worktreesRoot: string;
  scratchRoot: string;
  /** 不得进入被测仓库代码的环境变量名（token / secret）。 */
  denyEnv: readonly string[];
  now?: () => number;
}

/** 组装 JobDeps 与三个 handler。宿主只需提供"东西在哪"，`里面怎么用`全在这里。 */
export function createHandlers(host: HandlerHost): { deps: JobDeps; handlers: Record<string, JobHandler> } {
  const { config, github, writes, runtime, logger, token, worktreesRoot, scratchRoot } = host;

  const publisher: Publisher = createPublisher({
    config,
    github,
    writes,
    logger,
    push: ({ repo, branch }) => {
      const repoConfig = config.repos[repo];
      return pushBranch({
        repo,
        branch,
        remoteUrl: remoteUrlFor({ repo, ...(repoConfig?.remoteUrl ? { remoteUrl: repoConfig.remoteUrl } : {}) }),
        token,
        worktreesRoot,
        ...(repoConfig?.localPath ? { localPath: repoConfig.localPath } : {}),
        logger,
      });
    },
  });

  const workspace: WorkspaceProvider = {
    review: (request) =>
      provisionWorkspace({
        ...request,
        worktreesRoot,
        maxDiffLines: config.repos[request.repo]?.review.maxDiffLines ?? 4000,
        logger,
      }),
    base: ({ repo, baseRef, jobId, createBranch, localPath, remoteUrl }) => {
      const repoConfig = config.repos[repo];
      return provisionBaseWorkspace({
        repo,
        baseRef,
        jobId,
        ...(createBranch ? { createBranch } : {}),
        ...(localPath ?? repoConfig?.localPath ? { localPath: localPath ?? repoConfig?.localPath } : {}),
        ...(remoteUrl ?? repoConfig?.remoteUrl ? { remoteUrl: remoteUrl ?? repoConfig?.remoteUrl } : {}),
        token,
        worktreesRoot,
        logger,
      });
    },
    remove: (target: Workspace, removeLogger) => removeWorkspace(target, removeLogger),
    scratch: (repo) =>
      prepareScratchDir(
        scratchPath(scratchRoot, repo),
        `Scratch directory for opencode-github-webhook triage sessions of ${repo}.`,
      ),
    // 测试命令跑的是仓库自己的代码，所以不能让它看到 daemon 的凭证。
    runTests: ({ command, cwd }) =>
      runTestCommand({
        command,
        cwd,
        env: scrubbedEnvironment(process.env, { deny: host.denyEnv }),
        logger,
      }),
  };

  const deps: JobDeps = {
    config,
    github,
    writes,
    runtime,
    publisher,
    workspace,
    gitToken: token,
    ...(host.now ? { now: host.now } : {}),
  };

  return {
    deps,
    handlers: {
      review: createReviewHandler(deps),
      ready: createReadyHandler(deps),
      triage: createTriageHandler(deps),
    },
  };
}
