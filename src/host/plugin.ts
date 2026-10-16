import { Plugin } from "@opencode/plugin";
import { ConfigError, loadConfigFile, resolveSecret, type Config } from "../core/config.ts";
import { createGitHubClient } from "../core/github/client.ts";
import { createWriteQueue } from "../core/github/writeQueue.ts";
import { createReviewHandler } from "../core/jobs/review.ts";
import { createPublisher } from "../core/jobs/publish.ts";
import { createReadyHandler } from "../core/jobs/ready.ts";
import { createTriageHandler } from "../core/jobs/triage.ts";
import type { JobHandler } from "../core/jobs/types.ts";
import { createLogger } from "../core/log.ts";
import { createTextCollector } from "../core/session/text-collector.ts";
import { defaultConfigPath, defaultDbPath, scratchDir, worktreesDir } from "../core/state.ts";
import { openDatabase } from "../core/store/db.ts";
import { prepareScratchDir, scratchPath } from "../core/workspace/scratch.ts";
import { runTestCommand, scrubbedEnvironment } from "../core/workspace/test-run.ts";
import { pushBranch } from "../core/workspace/push.ts";
import {
  provisionBaseWorkspace,
  provisionWorkspace,
  remoteUrlFor,
  removeWorkspace,
} from "../core/workspace/provision.ts";
import { createWorkerLoop } from "./loop.ts";
import { createReconciler } from "./reconcile.ts";
import { createReceiver } from "./receiver.ts";
import { registerControlPlane } from "./rpc.ts";
import { createSessionRuntime, type PluginSessionContext } from "./session-runtime.ts";

function resolveToken(config: Config): string {
  const token = process.env[config.github.tokenEnv];
  if (!token || token.length === 0) {
    throw new ConfigError(`github token is not configured: set the ${config.github.tokenEnv} environment variable`);
  }
  return token;
}

export default Plugin.define({
  id: "github-webhook",
  async setup(ctx) {
    const configPath = typeof ctx.options.configPath === "string" ? ctx.options.configPath : defaultConfigPath();
    const config = loadConfigFile(configPath);
    const logger = createLogger({ level: config.logLevel });

    let secret: string;
    let token: string;
    try {
      secret = resolveSecret(config);
      token = resolveToken(config);
    } catch (error) {
      if (error instanceof ConfigError) logger.error("plugin cannot start", { error: error.message, configPath });
      throw error;
    }

    const dbPath = config.store.dbPath ?? defaultDbPath();
    const db = openDatabase(dbPath);

    // One long-lived event subscription: the session domain has no message-read method, so the
    // assistant text comes from `session.text.ended` (docs/research §C11).
    const collector = createTextCollector();
    const events = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: events.signal })) {
          collector.handle(event as { type: string; data?: unknown });
        }
      } catch (error) {
        if (!events.signal.aborted) logger.warn("event subscription ended", { error });
      }
    })();

    const runtime = createSessionRuntime({ ctx: ctx as unknown as PluginSessionContext, collector, logger });
    const github = createGitHubClient({ apiBase: config.github.apiBase, token, logger });
    const writes = createWriteQueue({ minIntervalMs: config.limits.writeMinIntervalMs, logger });
    const worktreesRoot = worktreesDir();
    const scratchRoot = scratchDir();

    // Publishing is the only code that writes branches and pull requests; it gets the push path
    // from here so the workspace layer keeps owning "where do refs and worktrees live".
    const publisher = createPublisher({
      config,
      github,
      writes,
      logger,
      push: ({ repo, branch }) =>
        pushBranch({
          repo,
          branch,
          remoteUrl: remoteUrlFor({ repo, ...(config.repos[repo]?.remoteUrl ? { remoteUrl: config.repos[repo]!.remoteUrl! } : {}) }),
          token,
          worktreesRoot,
          ...(config.repos[repo]?.localPath ? { localPath: config.repos[repo]!.localPath! } : {}),
          logger,
        }),
    });

    const handlers: Record<string, JobHandler> = {
      review: createReviewHandler({
        config,
        github,
        writes,
        runtime,
        worktreesRoot,
        gitToken: token,
        provision: (request) =>
          provisionWorkspace({
            ...request,
            worktreesRoot,
            maxDiffLines: config.repos[request.repo]?.review.maxDiffLines ?? 4000,
            logger,
          }),
        remove: (workspace, removeLogger) => removeWorkspace(workspace, removeLogger),
      }),
      ready: createReadyHandler({
        config,
        github,
        writes,
        runtime,
        scratchDir: ({ repo }) =>
          prepareScratchDir(scratchPath(scratchRoot, repo), `Scratch directory for opencode-github-webhook triage sessions of ${repo}.`),
        provisionBase: ({ repo, baseRef, jobId, createBranch, localPath, remoteUrl }) =>
          provisionBaseWorkspace({
            repo,
            baseRef,
            jobId,
            ...(createBranch ? { createBranch } : {}),
            ...(localPath ? { localPath } : {}),
            ...(remoteUrl ? { remoteUrl } : {}),
            token,
            worktreesRoot,
            logger,
          }),
        // The test command runs repository code, so it must not see the daemon's credentials.
        runTests: ({ command, cwd }) =>
          runTestCommand({
            command,
            cwd,
            env: scrubbedEnvironment(process.env, { deny: [config.github.tokenEnv, config.listen.secretEnv] }),
            logger,
          }),
        removeWorkspace: (workspace, cleanupLogger) => removeWorkspace(workspace, cleanupLogger),
        publisher,
      }),
      triage: createTriageHandler({
        config,
        github,
        writes,
        runtime,
        scratchDir: ({ repo }) =>
          prepareScratchDir(scratchPath(scratchRoot, repo), `Scratch directory for opencode-github-webhook triage sessions of ${repo}.`),
      }),
    };

    const receiver = createReceiver({ config, db, logger, secret });
    const loop = createWorkerLoop({ config, db, logger, handlers });
    // Reconcile owns "what did we miss": it runs at load and then on a timer, and it only queues
    // work whose kind has a handler in this process.
    const reconciler = createReconciler({
      config,
      db,
      logger,
      github,
      availableKinds: Object.keys(handlers),
      isPaused: () => loop.paused,
    });
    receiver.start();
    loop.start();
    reconciler.start();

    const control = await registerControlPlane({ ctx, db, logger, receiver, loop, config, configPath, dbPath });

    logger.info("github-webhook ready", {
      configPath,
      dbPath,
      dryRun: config.dryRun,
      listener: receiver.port ?? "unbound",
      repos: Object.keys(config.repos),
      handlers: Object.keys(handlers),
      reconcile: config.reconcile,
    });

    return async () => {
      events.abort();
      reconciler.stop();
      if (control) await control.dispose();
      await loop.stop();
      receiver.stop();
      db.close();
      logger.info("github-webhook stopped");
    };
  },
});
