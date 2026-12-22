import { Plugin } from "@opencode/plugin";
import { ConfigError, loadConfigFile, resolveSecret, resolveToken, validateConfig, type Config, type RepoRules } from "../config.ts";
import { createGitHubClient } from "../github/client.ts";
import { createIngest } from "../ingest.ts";
import { createLogFileSink, resolveLogPath, type LogFileSink } from "../log-file.ts";
import { createLogger } from "../log.ts";
import { formatWebhookPrompt } from "../prompt.ts";
import { createJobQueue } from "../queue.ts";
import { detectGitHubRepo } from "../repo-detect.ts";
import { createSessionTarget, type SessionContext } from "../session.ts";
import { createForwardChannel } from "./forward-channel.ts";
import { processState } from "./process-state.ts";
import { createReceiver } from "./receiver.ts";

/** stdout 与文件拿到同一行；文件写入失败由 sink 自行降级，绝不影响主流程。 */
function stdoutAndSink(sink: LogFileSink): (line: string) => void {
  return (line) => {
    process.stdout.write(line + "\n");
    sink.write(line);
  };
}

/** 日志文件 sink 是每进程一份：daemon 已存在时跟随它的 sink，否则按本 location 配置创建。 */
function acquireLogSink(config: Config): LogFileSink | undefined {
  const state = processState();
  if (state.daemon || state.logSink) return state.logSink;
  const path = resolveLogPath(config.logFile);
  if (!path) return undefined;
  const sink = createLogFileSink({ path });
  state.logSink = sink;
  return sink;
}

/** 去掉 `configPath`（它不是配置 schema 的一部分），其余 plugin options 直接当配置校验。 */
function inlineConfig(options: Record<string, unknown>): Record<string, unknown> {
  const { configPath: _configPath, ...rest } = options;
  return rest;
}

/** 决定要监听的仓库规则：显式 repos 优先，否则从当前 location 的 git remote 自动探测。 */
function resolveRules(options: {
  config: Config;
  directory: string;
  logger: ReturnType<typeof createLogger>;
}): RepoRules {
  const { config, directory, logger } = options;
  if (config.repos !== undefined) return config.repos;
  if (!config.autoDetectRepo) return {};

  const repo = detectGitHubRepo(directory);
  if (!repo) {
    logger.warn("仓库：未从当前目录探测到 GitHub remote，转发通道不会启动", { directory });
    return {};
  }
  logger.info("仓库：已自动探测", { directory, repo, events: Object.keys(config.events) });
  return { [repo]: config.events };
}

/**
 * 插件装配：第一个 location 搭起接收器、转发通道与内存队列；其余 location 直接跳过。
 * 插件只做一件事：把过滤后的 GitHub webhook 格式化成 prompt，发进配置的 session。
 */
export default Plugin.define({
  id: "github-webhook",
  async setup(ctx) {
    const context = ctx as unknown as SessionContext & { location?: { directory?: string } };
    const directory = context.location?.directory ?? "unknown";
    const rawOptions = (ctx.options ?? {}) as Record<string, unknown>;
    const configPath = typeof rawOptions.configPath === "string" ? rawOptions.configPath : undefined;
    const config = configPath ? loadConfigFile(configPath) : validateConfig(inlineConfig(rawOptions));
    const sink = acquireLogSink(config);
    const logger = createLogger({
      level: config.logLevel,
      ...(sink ? { write: stdoutAndSink(sink) } : {}),
    });

    let secret: string | undefined;
    let token: string | undefined;
    try {
      secret = resolveSecret(config);
      token = resolveToken(config);
      if (config.listen.enabled && !secret) {
        throw new ConfigError(
          `webhook secret is not configured: set listen.secret (e.g. "\${GHW_WEBHOOK_SECRET}") or the ${config.listen.secretEnv} environment variable`,
        );
      }
      if (config.forward.enabled && !token) {
        throw new ConfigError(`github token is not configured: set the ${config.github.tokenEnv} environment variable`);
      }
    } catch (error) {
      if (error instanceof ConfigError) logger.error("插件：无法启动", { error: error.message, configPath });
      throw error;
    }

    if (processState().daemon) {
      logger.info("插件：daemon 已存在，本 location 跳过", { directory });
      return;
    }

    const rules = resolveRules({ config, directory, logger });

    const sessionTarget = createSessionTarget({
      config,
      ctx: context,
      logger,
      defaultDirectory: directory,
    });

    const queue = createJobQueue({
      maxSize: config.queueMax,
      logger,
      handle: async (job) => {
        const prompt = formatWebhookPrompt(job);
        const result = await sessionTarget.send(prompt);
        logger.info("事件：已发送到 session", {
          jobId: job.id,
          event: job.event,
          action: job.action,
          repo: job.repo,
          sessionID: result.sessionID,
          created: result.created,
        });
      },
    });

    const ingest = createIngest({
      logger,
      ...(secret ? { secret } : {}),
      rules,
      hookIdAllowlist: config.listen.hookIdAllowlist,
      enqueue: (input) => queue.enqueue(input),
    });

    const receiver = createReceiver({ config, logger, ingest });
    const github =
      config.forward.enabled && token
        ? createGitHubClient({ apiBase: config.github.apiBase, token, logger })
        : null;
    const channel =
      config.forward.enabled && github && token
        ? createForwardChannel({ config, logger, github, token, rules, ingest })
        : null;

    receiver.start();
    channel?.start();

    logger.info("插件：github-webhook 就绪", {
      directory,
      configSource: configPath ?? "plugin options",
      listener: config.listen.enabled ? (receiver.port ?? "unbound") : "disabled",
      rules,
      sessionId: config.session.id ?? null,
      forward: config.forward.enabled,
      channel: channel?.status() ?? [],
    });

    const stop = async () => {
      receiver.stop();
      await channel?.stop();
      await queue.stop();
      logger.info("插件：github-webhook 已停止", { directory });
      if (processState().logSink === sink) {
        sink?.close();
        processState().logSink = undefined;
      }
    };
    processState().daemon = { stop, owner: directory };

    return async () => {
      if (processState().daemon?.stop === stop) processState().daemon = undefined;
      await stop();
    };
  },
});
