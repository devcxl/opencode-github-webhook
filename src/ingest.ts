import type { RepoRules } from "./config.ts";
import type { Logger } from "./log.ts";
import type { EnqueueInput, EnqueueResult } from "./queue.ts";
import { verifySignature } from "./signature.ts";

/** 收到的 delivery 原文，不关心由哪条通道承载。 */
export interface RawDelivery {
  headers: Headers;
  raw: Uint8Array;
}

/** 处理结果：回给 GitHub 的状态码与 JSON body。 */
export interface DeliveryResult {
  status: number;
  body: Record<string, unknown>;
}

export type DeliveryHandler = (delivery: RawDelivery) => DeliveryResult;

export interface Ingest {
  /** HTTP 入口用的处理函数：必须验签。 */
  deliver: DeliveryHandler;
  /** 转发通道用：WebSocket 已由 token 鉴权，跳过 HMAC 验签与 hook 白名单。 */
  forHook(hookId: number): DeliveryHandler;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** 内存去重：同一 X-GitHub-Delivery 只处理一次；Map 超过上限时淘汰最旧的。 */
function createSeenDeliveries(maxSize: number) {
  const seen = new Map<string, number>();
  return {
    has(id: string): boolean {
      return seen.has(id);
    },
    add(id: string, now: number): void {
      seen.set(id, now);
      if (seen.size > maxSize) {
        const oldest = seen.keys().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
    },
  };
}

/**
 * 两条入口共用的 delivery 处理：验签（仅 HTTP）→ 过滤 → 去重 → 入内存队列。
 * 只做本地操作，保证 GitHub 10 秒内拿到 2xx。
 */
export function createIngest(options: {
  logger: Logger;
  /** HTTP 入口的验签 secret；只走转发通道时可为空。 */
  secret?: string;
  rules: RepoRules;
  hookIdAllowlist?: string[];
  enqueue: (input: EnqueueInput) => EnqueueResult;
  now?: () => number;
  maxSeen?: number;
}): Ingest {
  const { logger, secret, rules, enqueue } = options;
  const allowlist = options.hookIdAllowlist ?? [];
  const now = options.now ?? Date.now;
  const seen = createSeenDeliveries(options.maxSeen ?? 2000);

  const handle = (delivery: RawDelivery, trusted: boolean): DeliveryResult => {
    const event = delivery.headers.get("x-github-event");
    const deliveryId = delivery.headers.get("x-github-delivery");
    if (!event || !deliveryId) {
      return { status: 400, body: { error: "missing X-GitHub-Event or X-GitHub-Delivery" } };
    }

    if (!trusted) {
      if (!secret) {
        logger.error("投递：HTTP 入口缺少 webhook secret");
        return { status: 503, body: { error: "webhook secret is not configured" } };
      }
      if (!verifySignature(secret, delivery.raw, delivery.headers.get("x-hub-signature-256"))) {
        logger.warn("投递：拒绝，签名无效", { event, deliveryId });
        return { status: 401, body: { error: "invalid signature" } };
      }
      const hookId = delivery.headers.get("x-github-hook-id");
      if (allowlist.length > 0 && (!hookId || !allowlist.includes(hookId))) {
        logger.warn("投递：拒绝，hook id 不在 allowlist", { event, deliveryId, hookId });
        return { status: 401, body: { error: "hook id not allowed" } };
      }
    }

    if (seen.has(deliveryId)) {
      return { status: 200, body: { outcome: "duplicate" } };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(delivery.raw));
    } catch {
      logger.warn("投递：拒绝，payload 不是 JSON", { event, deliveryId });
      return { status: 400, body: { error: "payload is not JSON" } };
    }

    const body = (payload ?? {}) as Record<string, any>;
    const action = text(body.action);
    const repo = text(body.repository?.full_name);
    const sender = text(body.sender?.login);
    seen.add(deliveryId, now());

    const ignored = (reason: string): DeliveryResult => {
      logger.info("投递：已忽略", { event, action, repo, deliveryId, reason });
      return { status: 200, body: { outcome: "ignored", reason } };
    };

    if (!repo) return ignored("no-repository");
    const repoRules = rules[repo];
    if (!repoRules) return ignored(`repo-not-allowed:${repo}`);
    const allowedActions = repoRules[event];
    if (allowedActions === undefined) return ignored(`event-not-in-filter:${event}`);
    if (allowedActions.length > 0 && (!action || !allowedActions.includes(action))) {
      return ignored(`action-not-in-filter:${action ?? "none"}`);
    }

    const result = enqueue({ deliveryId, event, action, repo, sender, payload });
    if (!result.accepted) {
      logger.warn("投递：队列已满，丢弃事件", { event, action, repo, deliveryId, reason: result.reason });
      return { status: 200, body: { outcome: "dropped", reason: result.reason ?? "queue-full" } };
    }

    logger.info("投递：已入队", { event, action, repo, deliveryId, jobId: result.job?.id });
    return { status: 202, body: { outcome: "accepted", jobId: result.job?.id } };
  };

  return {
    deliver: (delivery) => handle(delivery, false),
    forHook: () => (delivery) => handle(delivery, true),
  };
}
