import type { Logger } from "../core/log.ts";
import { agentPermissions, toolPolicyFor, type BotAgents } from "../core/policy/tools.ts";
import type { BotSessionRuntime, CreateSessionInput, WaitOptions } from "../core/session/runtime.ts";
import type { TextCollector } from "../core/session/text-collector.ts";

/** 本 runtime 需要的插件上下文切片（保持结构化，便于测试）。 */
export interface PluginSessionContext {
  session: {
    create(input: Record<string, unknown>): Promise<unknown>;
    prompt(input: Record<string, unknown>): Promise<unknown>;
    wait(input: Record<string, unknown>): Promise<unknown>;
    interrupt(input: Record<string, unknown>): Promise<unknown>;
    get(input: Record<string, unknown>): Promise<unknown>;
  };
  plugin: { list(input?: Record<string, unknown>): Promise<unknown> };
}

/** plugin.list 响应中本模块用到的字段。 */
interface PluginListPayload {
  data?: { id?: string; state?: { status?: string } }[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 把通用的 job runtime 桥接到 opencode 插件 API。
 *
 * 激活闸门用 `plugin.list({ location })`：这个查询本身就会加载该 location 的插件实例，同时告诉
 * 我们那个实例是否注册了 guard hook（docs/research §C4/C15/C16）。
 */
export function createSessionRuntime(options: {
  ctx: PluginSessionContext;
  collector: TextCollector;
  logger: Logger;
  /** 各角色的 agent id：session 权限按将要运行的 agent 推导（design §8.2）。 */
  botAgents: BotAgents;
  pluginId?: string;
}): BotSessionRuntime {
  const { ctx, collector, logger } = options;
  const pluginId = options.pluginId ?? "github-webhook";
  /** 本插件创建过的全部 session。保留已结束的，是因为来自它们的迟到权限请求也要被拒绝，
   * 而不是永远等下去。 */
  const botSessions = new Set<string>();

  async function isLocationActive(directory: string): Promise<boolean> {
    const payload = (await ctx.plugin.list({ location: { directory } })) as PluginListPayload;
    const entries = payload?.data ?? [];
    return entries.some((entry) => entry.id === pluginId && entry.state?.status === "active");
  }

  return {
    async createSession(input: CreateSessionInput) {
      // guard 策略跟着 agent id 走，而不是每个 job 各带一份：一张表，一处维护。
      const policy = toolPolicyFor(input.agent, options.botAgents);
      const info = (await ctx.session.create({
        title: input.title,
        agent: input.agent,
        ...(input.model ? { model: input.model } : {}),
        location: { directory: input.directory },
        metadata: input.metadata,
        ...(policy ? { permissions: agentPermissions(policy) } : {}),
      })) as { id?: string };
      if (!info?.id) throw new Error("session.create returned no id");
      botSessions.add(info.id);
      logger.debug("会话：宿主已创建会话", {
        sessionId: info.id,
        agent: input.agent,
        directory: input.directory,
        guarded: Boolean(policy),
      });
      return { id: info.id };
    },

    /**
     * 护栏激活闸门（design §5.2）：轮询 `plugin.list` 直到本插件在该目录 active 才允许 prompt。
     * 超时返回 false —— 调用方必须放弃这次会话，而不是在没有 guard 的情况下继续。
     */
    async ensureLocationActive(directory, gateOptions) {
      const timeoutMs = gateOptions?.timeoutMs ?? 5000;
      const pollMs = gateOptions?.pollMs ?? 250;
      const started = Date.now();
      const deadline = started + timeoutMs;
      let attempts = 0;
      for (;;) {
        attempts += 1;
        try {
          if (await isLocationActive(directory)) {
            logger.debug("会话：guard 激活闸门已通过", {
              directory,
              attempts,
              waitedMs: Date.now() - started,
              timeoutMs,
            });
            return true;
          }
        } catch (error) {
          logger.warn("会话：等待 guard 时 plugin.list 失败", { directory, error });
        }
        if (Date.now() >= deadline) {
          logger.error("会话：该 location 的 guard hook 未激活，拒绝发送 prompt", { directory, timeoutMs });
          return false;
        }
        await sleep(pollMs);
      }
    },

    async prompt(sessionID, text) {
      await ctx.session.prompt({ sessionID, text });
    },

    async wait(sessionID, waitOptions: WaitOptions) {
      const started = Date.now();
      logger.debug("会话：开始等待会话空闲", { sessionID, timeoutMs: waitOptions.timeoutMs });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), waitOptions.timeoutMs);
      });
      try {
        const outcome = await Promise.race([
          (async () => {
            await ctx.session.wait({ sessionID });
            return "idle" as const;
          })(),
          timeout,
        ]);
        logger.debug(outcome === "timeout" ? "会话：等待空闲超时" : "会话：会话已空闲", {
          sessionID,
          outcome,
          timeoutMs: waitOptions.timeoutMs,
          waitedMs: Date.now() - started,
        });
        return outcome;
      } catch (error) {
        logger.warn("会话：session.wait 失败", { sessionID, error });
        return "timeout";
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    async interrupt(sessionID) {
      try {
        await ctx.session.interrupt({ sessionID });
        logger.debug("会话：已打断会话", { sessionID });
      } catch (error) {
        logger.warn("会话：session.interrupt 失败", { sessionID, error });
      }
    },

    /** 最近一条助手消息的 id，作为 `waitForAssistantText` 的基线。 */
    lastAssistantMessageId(sessionID) {
      return collector.latest(sessionID)?.assistantMessageID ?? null;
    },

    /** 等一条新助手文本（消息 id 不等于 `since`）；超时记日志并返回 null。 */
    async waitForAssistantText(sessionID, textOptions) {
      const since = textOptions?.since ?? null;
      const graceMs = textOptions?.graceMs ?? 5000;
      const pollMs = textOptions?.pollMs ?? 150;
      const started = Date.now();
      const deadline = started + graceMs;
      for (;;) {
        const entry = collector.latest(sessionID);
        if (entry && entry.assistantMessageID !== since) {
          logger.debug("会话：已收到助手文本", {
            sessionID,
            chars: entry.text.length,
            waitedMs: Date.now() - started,
          });
          return entry.text;
        }
        if (Date.now() >= deadline) {
          logger.warn("会话：没有收到该 session 的助手文本", { sessionID, since, graceMs });
          return entry && entry.assistantMessageID !== since ? entry.text : null;
        }
        await sleep(pollMs);
      }
    },

    /** 会话累计成本与 token 数；拿不到会话信息时返回 null。 */
    async cost(sessionID) {
      const info = (await ctx.session.get({ sessionID })) as {
        cost?: number;
        tokens?: { input?: number; output?: number };
      };
      if (!info) return null;
      return {
        usd: Number(info.cost ?? 0),
        tokens: Number(info.tokens?.input ?? 0) + Number(info.tokens?.output ?? 0),
      };
    },

    /** 该 session 是否由本插件创建（含已结束的）：权限兜底据此决定要不要介入。 */
    ownsSession(sessionID) {
      return botSessions.has(sessionID);
    },

    forget(sessionID) {
      collector.forget(sessionID);
    },
  };
}
