/**
 * 插件装配层：每个 location 的 setup 在此读配置、解析凭证；第一个 location 负责搭起 daemon
 * （数据库、worker 泵、HTTP 入口、对账、转发通道、控制面 RPC），其余 location 只注册本地的 guard。
 */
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
import { createLogFileSink, resolveLogPath, type LogFileSink } from "../core/log-file.ts";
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

/** 从配置指定的环境变量读 token；缺失时抛 ConfigError，让插件启动即失败。 */
function resolveToken(config: Config): string {
  const token = process.env[config.github.tokenEnv];
  if (!token || token.length === 0) {
    throw new ConfigError(`github token is not configured: set the ${config.github.tokenEnv} environment variable`);
  }
  return token;
}

/** stdout 与文件拿到同一行；文件写入失败由 sink 自行降级，绝不影响主流程（design §10）。 */
function stdoutAndSink(sink: LogFileSink): (line: string) => void {
  return (line) => {
    process.stdout.write(line + "\n");
    sink.write(line);
  };
}

/**
 * 日志文件 sink 是每进程一份：daemon 已存在时跟随它的 sink（配置以第一个 location 为准），
 * 否则按本 location 的配置创建，并挂到 processState 供其余 location 复用。
 */
function acquireLogSink(config: Config): LogFileSink | undefined {
  const state = processState();
  if (state.daemon || state.logSink) return state.logSink;
  const path = resolveLogPath(config.logFile);
  if (!path) return undefined;
  const sink = createLogFileSink({ path });
  state.logSink = sink;
  return sink;
}

/**
 * opencode 按 location 加载插件实例，并只为该 location 的请求求值这个实例的 hook（docs/research
 * §C15）；而每个实例有自己的模块注册表 —— 所以 daemon 挂在 `globalThis` 上（process-state.ts），
 * 不放模块变量。三个实例意味着三个 worker 抢一条队列、三个监听器抢一个端口，实测见过。
 *
 * 因此：第一个 location 搭建 daemon，每个 location 注册自己的 guard hook。
 */

export default Plugin.define({
  id: "github-webhook",
  async setup(ctx) {
    const context = ctx as unknown as PluginSessionContext & { location?: { directory?: string } };
    const directory = context.location?.directory ?? "unknown";
    const configPath = typeof ctx.options.configPath === "string" ? ctx.options.configPath : defaultConfigPath();
    const config = loadConfigFile(configPath);
    const running = processState().daemon;
    const sink = acquireLogSink(config);
    const logger = createLogger({
      level: config.logLevel,
      ...(sink ? { write: stdoutAndSink(sink) } : {}),
    });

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

    // 额外的 location：只有 guard 是按 location 的，daemon 已经在跑了。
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

    // 一条常驻的事件订阅：session 域没有读取消息的方法，助手文本只能来自 `session.text.ended`
    // （docs/research §C11）。
    const collector = createTextCollector();
    const events = new AbortController();
    // 下面几行才赋值；订阅先启动，免得漏掉事件。
    let guard: Guard | undefined;
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: events.signal })) {
          collector.handle(event as { type: string; data?: unknown });
          // 权限请求可能来自任何 location；由拥有该目录的 guard 来应答。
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

    // 护栏层（design §8.2）在任何东西能建 session 之前注册，所以 job 的第一次模型请求就已经在
    // 裁剪过的工具集与调用闸门之下运行。
    guard = makeGuard(runtime);
    await guard.register();
    registerGuard(directory, guard);

    // 发布是唯一写分支和 PR 的代码；push 路径从这里注入，好让 workspace 层继续掌管
    // "ref 与 worktree 住在哪里"。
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
        // 测试命令跑的是仓库自己的代码，所以不能让它看到 daemon 的凭证。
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
    // reconcile 管的是"我们漏了什么"：加载时跑一次，之后按定时器跑；它只把本进程有 handler
    // 的那些 kind 排进队列。
    const reconciler = createReconciler({
      config,
      db,
      logger,
      github,
      availableKinds: Object.keys(handlers),
      isPaused: () => loop.paused,
    });
    // 第二条入口（ADR 0004）：插件自己持有事件流，于是实时 delivery 既不需要外部转发器，
    // 也不需要上面那个监听端口。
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
      // 最后一步收口文件句柄；只有搭起 daemon 的 location 持有 sink。
      if (processState().logSink === sink) {
        sink?.close();
        processState().logSink = undefined;
      }
    };
    processState().daemon = { runtime, stop, owner: directory };

    return async () => {
      // 只有搭起 daemon 的那个 location 负责拆它；次要 location 从来没有 daemon。
      if (processState().daemon?.stop === stop) processState().daemon = undefined;
      await stop();
    };
  },
});
