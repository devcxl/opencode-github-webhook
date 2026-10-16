import type { Logger } from "../core/log.ts";
import { agentPermissions, toolPolicyFor, type BotAgents } from "../core/policy/tools.ts";
import type { BotSessionRuntime, CreateSessionInput, WaitOptions } from "../core/session/runtime.ts";
import type { TextCollector } from "../core/session/text-collector.ts";

/** The slice of the plugin context this runtime needs (kept structural for testability). */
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

interface PluginListPayload {
  data?: { id?: string; state?: { status?: string } }[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Bridges the generic job runtime to the opencode plugin API.
 *
 * The activation gate uses `plugin.list({ location })`: the query itself is what loads the plugin
 * instance for a location, and it also tells us whether that instance registered its guard hooks
 * (docs/research §C4/C15/C16).
 */
export function createSessionRuntime(options: {
  ctx: PluginSessionContext;
  collector: TextCollector;
  logger: Logger;
  /** Agent ids per role: session permissions are derived from the agent that will run (design §8.2). */
  botAgents: BotAgents;
  pluginId?: string;
}): BotSessionRuntime {
  const { ctx, collector, logger } = options;
  const pluginId = options.pluginId ?? "github-webhook";
  /** Every session this plugin ever created. Kept (not just live ones) so a late permission ask
   * from a finished session is still rejected instead of waiting forever. */
  const botSessions = new Set<string>();

  async function isLocationActive(directory: string): Promise<boolean> {
    const payload = (await ctx.plugin.list({ location: { directory } })) as PluginListPayload;
    const entries = payload?.data ?? [];
    return entries.some((entry) => entry.id === pluginId && entry.state?.status === "active");
  }

  return {
    async createSession(input: CreateSessionInput) {
      // The guard policy travels with the agent id, not with each job: one table, one place.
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
      return { id: info.id };
    },

    async ensureLocationActive(directory, gateOptions) {
      const timeoutMs = gateOptions?.timeoutMs ?? 5000;
      const pollMs = gateOptions?.pollMs ?? 250;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        try {
          if (await isLocationActive(directory)) return true;
        } catch (error) {
          logger.warn("plugin.list failed while waiting for the guard", { directory, error });
        }
        if (Date.now() >= deadline) {
          logger.error("guard hooks are not active for this location; refusing to prompt", { directory, timeoutMs });
          return false;
        }
        await sleep(pollMs);
      }
    },

    async prompt(sessionID, text) {
      await ctx.session.prompt({ sessionID, text });
    },

    async wait(sessionID, waitOptions: WaitOptions) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), waitOptions.timeoutMs);
      });
      try {
        return await Promise.race([
          (async () => {
            await ctx.session.wait({ sessionID });
            return "idle" as const;
          })(),
          timeout,
        ]);
      } catch (error) {
        logger.warn("session.wait failed", { sessionID, error });
        return "timeout";
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    async interrupt(sessionID) {
      try {
        await ctx.session.interrupt({ sessionID });
      } catch (error) {
        logger.warn("session.interrupt failed", { sessionID, error });
      }
    },

    lastAssistantMessageId(sessionID) {
      return collector.latest(sessionID)?.assistantMessageID ?? null;
    },

    async waitForAssistantText(sessionID, textOptions) {
      const since = textOptions?.since ?? null;
      const graceMs = textOptions?.graceMs ?? 5000;
      const pollMs = textOptions?.pollMs ?? 150;
      const deadline = Date.now() + graceMs;
      for (;;) {
        const entry = collector.latest(sessionID);
        if (entry && entry.assistantMessageID !== since) return entry.text;
        if (Date.now() >= deadline) {
          logger.warn("no assistant text arrived for this session", { sessionID, since, graceMs });
          return entry && entry.assistantMessageID !== since ? entry.text : null;
        }
        await sleep(pollMs);
      }
    },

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

    ownsSession(sessionID) {
      return botSessions.has(sessionID);
    },

    forget(sessionID) {
      collector.forget(sessionID);
    },
  };
}
