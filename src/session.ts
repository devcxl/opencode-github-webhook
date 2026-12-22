import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Config } from "./config.ts";
import type { Logger } from "./log.ts";
import { defaultSessionStatePath } from "./state.ts";

export interface SessionRef {
  providerID: string;
  id: string;
  variant?: string;
}

/** 插件只需要 session 域的这三个方法。 */
export interface SessionContext {
  session: {
    get(input: { sessionID: string }): Promise<unknown>;
    create(input: Record<string, unknown>): Promise<unknown>;
    prompt(input: { sessionID: string; text: string }): Promise<unknown>;
  };
}

export interface SessionTarget {
  /** 把 prompt 发给目标 session；不存在时自动新建并记录 id。 */
  send(text: string): Promise<{ sessionID: string; created: boolean }>;
  currentId(): string | null;
}

function parseModel(model: Config["session"]["model"]): SessionRef | undefined {
  if (!model) return undefined;
  if (typeof model !== "string") return model;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    throw new Error(`session.model must be "providerID/id", got ${JSON.stringify(model)}`);
  }
  return { providerID: model.slice(0, slash), id: model.slice(slash + 1) };
}

function readSavedSession(path: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { sessionID?: unknown };
    return typeof raw.sessionID === "string" && raw.sessionID.length > 0 ? raw.sessionID : null;
  } catch {
    return null;
  }
}

function saveSession(path: string, sessionID: string, logger: Logger): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ sessionID }, null, 2) + "\n", { mode: 0o600 });
  } catch (error) {
    logger.warn("会话：无法记录目标 session id", { path, error });
  }
}

/**
 * 目标 session 解析：优先使用配置的固定 sessionID；否则复用上次自动创建的 session；
 * 都没有或已失效时按配置的 agent/model/directory 新建，并把 id 记到状态文件。
 */
export function createSessionTarget(options: {
  config: Config;
  ctx: SessionContext;
  logger: Logger;
  defaultDirectory: string;
  /** 测试可注入临时路径；默认 `$XDG_STATE_HOME/opencode-github-webhook/sessions.json`。 */
  statePath?: string;
}): SessionTarget {
  const { config, ctx, logger, defaultDirectory } = options;
  const statePath = options.statePath ?? defaultSessionStatePath();
  const fixedId = config.session.id ?? null;
  let savedId = readSavedSession(statePath);
  let targetId: string | null = fixedId ?? savedId;

  async function exists(sessionID: string): Promise<boolean> {
    try {
      return Boolean(await ctx.session.get({ sessionID }));
    } catch {
      return false;
    }
  }

  async function resolveId(): Promise<{ sessionID: string; created: boolean }> {
    if (targetId && (await exists(targetId))) {
      return { sessionID: targetId, created: false };
    }
    if (targetId) {
      logger.warn("会话：目标 session 不存在，将自动新建", { sessionID: targetId });
    }

    // 固定 session 失效时，之前自动创建的 session 如果还在，可以继续用。
    if (fixedId && savedId && savedId !== fixedId && (await exists(savedId))) {
      targetId = savedId;
      return { sessionID: savedId, created: false };
    }

    const model = parseModel(config.session.model);
    const input: Record<string, unknown> = {
      title: config.session.title,
      agent: config.session.agent,
      location: { directory: config.session.directory ?? defaultDirectory },
      metadata: { source: "opencode-github-webhook" },
      ...(model ? { model } : {}),
    };
    const created = (await ctx.session.create(input)) as { id?: string };
    if (!created?.id) throw new Error("session.create returned no id");
    targetId = created.id;
    savedId = created.id;
    saveSession(statePath, created.id, logger);
    logger.info("会话：已自动新建目标 session", { sessionID: created.id });
    return { sessionID: created.id, created: true };
  }

  return {
    async send(text) {
      const first = await resolveId();
      try {
        await ctx.session.prompt({ sessionID: first.sessionID, text });
        return first;
      } catch (error) {
        // 固定 session 可能在 get 与 prompt 之间被删掉：确认它真的不在了就自动新建一次。
        if (first.sessionID !== fixedId) throw error;
        if (await exists(first.sessionID)) throw error;
        logger.warn("会话：向固定 session 发送失败，改为自动新建", { sessionID: first.sessionID, error });
        targetId = null;
        if (savedId === first.sessionID) savedId = null;
        const next = await resolveId();
        await ctx.session.prompt({ sessionID: next.sessionID, text });
        return next;
      }
    },
    currentId() {
      return targetId;
    },
  };
}
