import { homedir } from "node:os";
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
import type { BotSessionRuntime } from "../core/session/runtime.ts";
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
import { createForwardChannel } from "./forward-channel.ts";
import { createGuard, type Guard } from "./guard.ts";
import { guardFor, registerGuard, unregisterGuard } from "./guard-registry.ts";
import { processState } from "./process-state.ts";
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

/**
 * opencode loads a plugin instance per location and evaluates that instance's hooks for requests in
 * that location (docs/research §C15), and each instance has its own module registry — so the daemon
 * lives on `globalThis` (process-state.ts), not in a module variable. Three instances meant three
 * workers draining one queue and three listeners fighting for one port, seen live.
 *
 * So: the first location builds the daemon, every location registers its own guard hooks.
 */

export default Plugin.define({
  id: "github-webhook",
  async setup(ctx) {
    const context = ctx as unknown as PluginSessionContext & { location?: { directory?: string } };
    const directory = context.location?.directory ?? "unknown";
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

    const worktreesRoot = worktreesDir();
    const scratchRoot = scratchDir();

    const makeGuard = (runtime: BotSessionRuntime): Guard =>
      createGuard({
        ctx: ctx as unknown as Parameters<typeof createGuard>[0]["ctx"],
        agents: config.agents,
        logger,
        allowedWriteRoots: [worktreesRoot, scratchRoot],
        homeDir: homedir(),
        ownsSession: (sessionID) => runtime.ownsSession(sessionID),
      });

    // Additional locations: only the guard is location-scoped, the daemon is already running.
    const running = processState().daemon;
    if (running) {
      const guard = makeGuard(running.runtime);
      await guard.register();
      registerGuard(directory, guard);
      logger.info("guard registered for an additional location", { directory, owner: running.owner });
      return async () => {
        await guard.dispose();
        unregisterGuard(directory);
        logger.info("guard released for this location", { directory });
      };
    }

    const dbPath = config.store.dbPath ?? defaultDbPath();
    const db = openDatabase(dbPath);

    // One long-lived event subscription: the session domain has no message-read method, so the
    // assistant text comes from `session.text.ended` (docs/research §C11).
    const collector = createTextCollector();
    const events = new AbortController();
    // Assigned a few lines below; the subscription starts before it so no event is missed.
    let guard: Guard | undefined;
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: events.signal })) {
          collector.handle(event as { type: string; data?: unknown });
          // Permission asks can come from any location; the guard owning that directory answers.
          const payload = event as { location?: { directory?: string } };
          (guardFor(payload.location?.directory) ?? guard)?.handlePermissionAsked(event);
        }
      } catch (error) {
        if (!events.signal.aborted) logger.warn("event subscription ended", { error });
      }
    })();

    const runtime = createSessionRuntime({
      ctx: context,
      collector,
      logger,
      botAgents: config.agents,
    });
    const github = createGitHubClient({ apiBase: config.github.apiBase, token, logger });
    const writes = createWriteQueue({ minIntervalMs: config.limits.writeMinIntervalMs, logger });

    // The guardrail layer (design §8.2) is registered before anything can create a session, so the
    // very first model request of a job already runs with the pruned tool set and the call gate.
    guard = makeGuard(runtime);
    await guard.register();
    registerGuard(directory, guard);

    // Publishing is the only code that writes branches and pull requests; it gets the push path
    // from here so the workspace layer keeps owning "where do refs and worktrees live".
    const publisher = createPublisher({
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
    // The second ingress (ADR 0004): the plugin holds the event stream itself, so real-time
    // deliveries need neither an external forwarder nor the listening port above.
    const channel = createForwardChannel({ config, db, logger, github, secret, token });

    receiver.start();
    loop.start();
    reconciler.start();
    channel.start();

    const control = await registerControlPlane({
      ctx,
      db,
      logger,
      receiver,
      loop,
      config,
      configPath,
      dbPath,
      channel,
    });

    logger.info("github-webhook ready", {
      directory,
      configPath,
      dbPath,
      dryRun: config.dryRun,
      listener: config.listen.enabled ? (receiver.port ?? "unbound") : "disabled",
      repos: Object.keys(config.repos),
      handlers: Object.keys(handlers),
      reconcile: config.reconcile,
      forward: config.forward,
      channel: channel.status(),
      guard: guard.stats(),
    });

    const stop = async () => {
      events.abort();
      await guard?.dispose();
      unregisterGuard(directory);
      reconciler.stop();
      await channel.stop();
      if (control) await control.dispose();
      await loop.stop();
      receiver.stop();
      db.close();
      logger.info("github-webhook stopped", { directory });
    };
    processState().daemon = { runtime, stop, owner: directory };

    return async () => {
      // Only the location that built the daemon tears it down; a secondary location never had one.
      if (processState().daemon?.stop === stop) processState().daemon = undefined;
      await stop();
    };
  },
});
