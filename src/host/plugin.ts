/**
 * 插件装配层：每个 location 的 setup 在此读配置、解析凭证；第一个 location 负责搭起 daemon
 * （数据库、worker 泵、HTTP 入口、转发通道、控制面 RPC），其余 location 只注册本地的 guard。
 */
import { homedir } from "node:os";
import { Plugin } from "@opencode/plugin";
import { ConfigError, loadConfigFile, resolveSecret, type Config } from "../config.ts";
import { createGitHubClient } from "../github/client.ts";
import { createWriteQueue } from "../github/writeQueue.ts";
import { createLogFileSink, resolveLogPath, type LogFileSink } from "../log-file.ts";
import { createLogger } from "../log.ts";
import type { BotSessionRuntime } from "../session/runtime.ts";
import { createTextCollector } from "../session/text-collector.ts";
import { defaultConfigPath, defaultDbPath, scratchDir, worktreesDir } from "../state.ts";
import { StorageUnavailableError, openDatabase } from "../store/db.ts";
import type { StoreDatabase } from "../store/migrations.ts";
import { createHandlers } from "../jobs/handlers.ts";
import { createForwardChannel } from "./forward-channel.ts";
import { createGuard, type Guard } from "./guard.ts";
import { guardFor, registerGuard, unregisterGuard } from "./guard-registry.ts";
import { processState } from "./process-state.ts";
import { createWorkerLoop } from "./loop.ts";
import { createReceiver } from "./receiver.ts";
import { registerControlPlane, registerDegradedControlPlane } from "./rpc.ts";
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
      if (error instanceof ConfigError) logger.error("插件：无法启动", { error: error.message, configPath });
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
      logger.info("护栏：已为额外 location 注册", { directory, owner: running.owner });
      return async () => {
        await guard.dispose();
        unregisterGuard(directory);
        logger.info("护栏：已释放该 location", { directory });
      };
    }

    const dbPath = config.store.dbPath ?? defaultDbPath();

    // 存储坏了不能让插件整个加载失败：护栏是安全能力，缺了它等于把用户的 session
    // 裸露在模型与工具面前（design §8.2）。所以这里降级——只起护栏，不接事件，
    // 并通过控制面把原因报出来（issue #59）。
    let db: StoreDatabase | undefined;
    let storageError: string | null = null;
    try {
      db = openDatabase(dbPath);
    } catch (error) {
      if (!(error instanceof StorageUnavailableError)) throw error;
      storageError = error.message;
      logger.error("插件：存储不可用——只启动护栏，不接事件", { dbPath, error: storageError });
    }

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
        if (!events.signal.aborted) logger.warn("插件：事件订阅已结束", { error });
      }
    })();

    const runtime = createSessionRuntime({
      ctx: context,
      collector,
      logger,
      botAgents: config.agents,
    });
    const github = createGitHubClient({ apiBase: config.github.apiBase, token, logger });
    const writes = createWriteQueue({ minIntervalMs: config.limits.writeMinIntervalMs});

    // 护栏层（design §8.2）在任何东西能建 session 之前注册，所以 job 的第一次模型请求就已经在
    // 裁剪过的工具集与调用闸门之下运行。
    guard = makeGuard(runtime);
    await guard.register();
    registerGuard(directory, guard);

    const denyEnv = [config.github.tokenEnv, config.listen.secretEnv];
    const { handlers } = createHandlers({
      config,
      github,
      writes,
      runtime,
      logger,
      token,
      worktreesRoot,
      scratchRoot,
      denyEnv,
    });

    // 存储不可用时，下面这些"接事件、干活"的东西一律不启动。
    const receiver = db ? createReceiver({ config, db, logger, secret }) : null;
    const loop = db ? createWorkerLoop({ config, db, logger, handlers }) : null;
    // 第二条入口（ADR 0004）：插件自己持有事件流，于是实时 delivery 既不需要外部转发器，
    // 也不需要上面那个监听端口。
    const channel = db ? createForwardChannel({ config, db, logger, github, secret, token }) : null;

    receiver?.start();
    loop?.start();
    channel?.start();

    const control = storageError
      ? await registerDegradedControlPlane({ ctx, logger, config, configPath, dbPath, error: storageError })
      : await registerControlPlane({
          ctx,
          db: db!,
          logger,
          receiver: receiver!,
          loop: loop!,
          config,
          configPath,
          dbPath,
          channel: channel!,
        });

    logger.info("插件：github-webhook 就绪", {
      directory,
      configPath,
      dbPath,
      dryRun: config.dryRun,
      listener: config.listen.enabled ? (receiver?.port ?? "unbound") : "disabled",
      repos: Object.keys(config.repos),
      handlers: Object.keys(handlers),
      forward: config.forward,
      channel: channel?.status() ?? [],
      guard: guard.stats(),
      ...(storageError ? { storage: "unavailable" } : {}),
    });

    const stop = async () => {
      events.abort();
      await guard?.dispose();
      unregisterGuard(directory);
      await channel?.stop();
      if (control) await control.dispose();
      await loop?.stop();
      receiver?.stop();
      db?.$client.close();
      logger.info("插件：github-webhook 已停止", { directory });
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
