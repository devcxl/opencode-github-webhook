import type { GitHubClient } from "../core/github/client.ts";
import type { Logger } from "../core/log.ts";
import { parseRepo } from "../core/repo.ts";

/**
 * The GitHub side of the forward channel: the dev webhook's whole life — create, sweep, delete,
 * activate — with the error classification the connection state machine needs to decide between
 * "retry" and "this account or token scope can never work".
 */

/** GitHub's forwarding service puts its hook on this host; that is what the sweep looks for. */
export const FORWARDER_URL_PREFIX = "https://webhook-forwarder.github.com";

export interface HookRecord {
  id?: number;
  ws_url?: string;
  url?: string;
  config?: { url?: string };
}

export function messageOf(error: unknown): string {
  return String((error as Error)?.message ?? "");
}

/** GitHub answers 404 when the hook is already gone: deleting twice is not an error. */
export function isAlreadyGone(error: unknown): boolean {
  return /\bfailed with 404\b/.test(messageOf(error));
}

/** 403 is the forwarding preview declining: retrying cannot succeed. */
export function isForbidden(error: unknown): boolean {
  return /\bfailed with 403\b/.test(messageOf(error));
}

export interface HookLifecycle {
  create(repo: string): Promise<HookRecord>;
  /** How many stale dev webhooks the sweep removed, and whether the listing itself failed. */
  sweepStale(repo: string): Promise<{ deleted: number; listFailed: boolean }>;
  remove(repo: string, hookId: number): Promise<"deleted" | "gone" | "failed">;
  /** Make the hook deliver: only ever called after the socket is up (events before that are lost). */
  activate(repo: string, hookId: number): Promise<void>;
}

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
      return "deleted";
    } catch (error) {
      if (isAlreadyGone(error)) return "gone";
      logger.warn("forward channel could not delete a dev webhook", { repo, hookId, error });
      return "failed";
    }
  }

  return {
    async create(repo) {
      const { owner, name } = parseRepo(repo);
      return await github.request<HookRecord>("POST", `/repos/${owner}/${name}/hooks`, {
        body: {
          name: "cli",
          events: input.events,
          active: false,
          config: { content_type: "json", insecure_ssl: "0", secret: input.secret },
        },
      });
    },

    /**
     * Delete the dev webhooks an earlier run (or a crashed one) left behind.
     *
     * GitHub's forwarder hooks never expire and the platform caps 20 hooks per event type, so
     * leaving them around eventually breaks forwarding for everyone. We cannot reuse them either:
     * the `ws_url` only comes from the create response, so a stale hook is always rebuilt.
     *
     * The operator accepted (ADR 0004) that this also removes hooks a human created with
     * `gh webhook forward` — the rule stays simple and every deletion is logged with its id.
     */
    async sweepStale(repo) {
      const { owner, name } = parseRepo(repo);
      let hooks: HookRecord[];
      try {
        hooks = await github.request<HookRecord[]>("GET", `/repos/${owner}/${name}/hooks`);
      } catch (error) {
        logger.warn("forward channel could not list hooks to sweep; continuing", { repo, error });
        return { deleted: 0, listFailed: true };
      }
      const forwarderHooks = (Array.isArray(hooks) ? hooks : []).filter((hook) =>
        String(hook.config?.url ?? hook.url ?? "").startsWith(FORWARDER_URL_PREFIX),
      );
      let deleted = 0;
      for (const hook of forwarderHooks) {
        const id = Number(hook.id);
        if (!Number.isFinite(id)) continue;
        const outcome = await remove(repo, id);
        if (outcome === "failed") continue; // logged; keep sweeping the rest
        deleted += 1;
        logger.info("forward channel removed a stale dev webhook", {
          repo,
          hookId: id,
          outcome,
          url: hook.config?.url,
        });
      }
      if (forwarderHooks.length > 0) {
        logger.info("forward channel swept stale dev webhooks", { repo, deleted });
      }
      return { deleted, listFailed: false };
    },

    remove,

    async activate(repo, hookId) {
      const { owner, name } = parseRepo(repo);
      await github.request("PATCH", `/repos/${owner}/${name}/hooks/${hookId}`, { body: { active: true } });
    },
  };
}
