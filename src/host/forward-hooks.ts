import type { GitHubClient } from "../core/github/client.ts";
import type { Logger } from "../core/log.ts";
import { parseRepo } from "../core/repo.ts";

/**
 * 转发通道的 GitHub 侧：dev webhook 的一生 —— 创建、清扫、删除、激活 —— 附带连接状态机需要的
 * 错误分类，用来区分"重试"与"这个账号或 token 权限永远不行"。
 */

/** GitHub 的转发服务把 hook 放在这个域名下；清扫就按它识别。 */
export const FORWARDER_URL_PREFIX = "https://webhook-forwarder.github.com";

/** GitHub hook 响应里本模块用到的字段，其余字段不解析。 */
export interface HookRecord {
  id?: number;
  ws_url?: string;
  url?: string;
  config?: { url?: string };
}

/** 从任意抛出物里取错误消息文本；非 Error 抛出物得到空串。 */
export function messageOf(error: unknown): string {
  return String((error as Error)?.message ?? "");
}

/** GitHub 在 hook 已经不存在时回 404：删两次不算错误。 */
export function isAlreadyGone(error: unknown): boolean {
  return /\bfailed with 404\b/.test(messageOf(error));
}

/** 403 是转发预览拒绝：重试不可能成功。 */
export function isForbidden(error: unknown): boolean {
  return /\bfailed with 403\b/.test(messageOf(error));
}

/** dev webhook 的生命周期：创建、清扫、删除、激活。 */
export interface HookLifecycle {
  /** 创建 active=false 的 dev webhook；`ws_url` 只在创建响应里出现。 */
  create(repo: string): Promise<HookRecord>;
  /** 清扫删掉了多少陈旧 dev webhook，以及列表本身是否失败。 */
  sweepStale(repo: string): Promise<{ deleted: number; listFailed: boolean }>;
  /** 删除 hook；404 归为 `gone`，其余失败归为 `failed`。 */
  remove(repo: string, hookId: number): Promise<"deleted" | "gone" | "failed">;
  /** 让 hook 开始投递：只在 socket 就绪后调用（此前的事件会丢）。 */
  activate(repo: string, hookId: number): Promise<void>;
}

/**
 * 组装 dev webhook 的生命周期助手。`secret` 写进 hook 配置，GitHub 用它签发送来的 delivery；
 * `create`/`activate` 失败时抛错，交给连接状态机判断，`remove`/`sweepStale` 自行分类失败。
 */
export function createHookLifecycle(input: {
  github: GitHubClient;
  logger: Logger;
  secret: string;
  events: readonly string[];
}): HookLifecycle {
  const { github, logger } = input;

  async function remove(repo: string, hookId: number): Promise<"deleted" | "gone" | "failed"> {
    const { owner, name } = parseRepo(repo);
    try {
      await github.request("DELETE", `/repos/${owner}/${name}/hooks/${hookId}`);
      logger.debug("转发通道：已删除 dev webhook", { repo, hookId, outcome: "deleted" });
      return "deleted";
    } catch (error) {
      if (isAlreadyGone(error)) {
        logger.debug("转发通道：dev webhook 已不存在", { repo, hookId, outcome: "gone" });
        return "gone";
      }
      logger.warn("转发通道：无法删除 dev webhook", { repo, hookId, error });
      return "failed";
    }
  }

  return {
    async create(repo) {
      const { owner, name } = parseRepo(repo);
      logger.debug("转发通道：正在创建 dev webhook", { repo, events: input.events });
      const hook = await github.request<HookRecord>("POST", `/repos/${owner}/${name}/hooks`, {
        body: {
          name: "cli",
          events: input.events,
          active: false,
          config: { content_type: "json", insecure_ssl: "0", secret: input.secret },
        },
      });
      logger.debug("转发通道：dev webhook 已创建", { repo, hookId: hook.id ?? null, hasWsUrl: Boolean(hook.ws_url) });
      return hook;
    },

    /**
     * 删掉上一轮运行（或崩溃的那次）留下的 dev webhook。
     *
     * GitHub 的转发 hook 从不失效，而平台对每种事件类型最多 20 个 hook，留着它们最终会拖垮
     * 所有人的转发。我们也没法复用它们：`ws_url` 只出现在创建响应里，所以陈旧 hook 一律重建。
     *
     * 操作者已知悉（ADR 0004）这会连带删掉人工 `gh webhook forward` 创建的 hook —— 规则保持
     * 简单，每次删除都带 id 记日志。
     */
    async sweepStale(repo) {
      const { owner, name } = parseRepo(repo);
      let hooks: HookRecord[];
      try {
        hooks = await github.request<HookRecord[]>("GET", `/repos/${owner}/${name}/hooks`);
      } catch (error) {
        logger.warn("转发通道：无法列出 hook 供清扫，继续", { repo, error });
        return { deleted: 0, listFailed: true };
      }
      const forwarderHooks = (Array.isArray(hooks) ? hooks : []).filter((hook) =>
        String(hook.config?.url ?? hook.url ?? "").startsWith(FORWARDER_URL_PREFIX),
      );
      logger.debug("转发通道：已识别陈旧的 dev webhook", {
        repo,
        listed: Array.isArray(hooks) ? hooks.length : 0,
        stale: forwarderHooks.length,
      });
      let deleted = 0;
      for (const hook of forwarderHooks) {
        const id = Number(hook.id);
        if (!Number.isFinite(id)) continue;
        const outcome = await remove(repo, id);
        if (outcome === "failed") continue; // 已记日志；继续清扫其余的 hook
        deleted += 1;
        logger.info("转发通道：已删除陈旧的 dev webhook", {
          repo,
          hookId: id,
          outcome,
          url: hook.config?.url,
        });
      }
      if (forwarderHooks.length > 0) {
        logger.info("转发通道：已清扫陈旧的 dev webhook", { repo, deleted });
      }
      return { deleted, listFailed: false };
    },

    remove,

    async activate(repo, hookId) {
      const { owner, name } = parseRepo(repo);
      logger.debug("转发通道：正在激活 dev webhook", { repo, hookId });
      await github.request("PATCH", `/repos/${owner}/${name}/hooks/${hookId}`, { body: { active: true } });
      logger.debug("转发通道：dev webhook 已激活", { repo, hookId });
    },
  };
}
