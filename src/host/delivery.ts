import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { route } from "../core/router/route.ts";
import { verifySignature } from "../core/signature.ts";
import { handleDelivery, recordDelivery } from "../core/store/jobs.ts";

/**
 * delivery 变成 job 的唯一入口（design §6，ticket #23）。
 *
 * delivery 可能来自 HTTP 监听器，也可能来自 forward channel 的 WebSocket。两条入口都以
 * "原始字节 + GitHub 头"的形式交给这里，于是签名校验、hook 白名单、路由与幂等都只有一份，
 * 不会在两条入口之间漂移。
 *
 * 刻意做成同步：它做的全是本地操作 —— 校验、解析、路由、一次 SQLite 写入。
 */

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

/** 两条入口共用的同步 delivery 处理函数。 */
export type DeliveryHandler = (delivery: RawDelivery) => DeliveryResult;

interface EventFacts {
  event: string;
  deliveryId: string;
  hookId: string | null;
  action: string | null;
  repo: string;
  targetNumber: number;
  headSha: string | null;
  sender: string | null;
}

/** 从 headers 与 payload 里提取落库与路由要用的事实字段；payload 结构与事件对不上时退回安全默认值。 */
function readEventFacts(headers: Headers, payload: unknown): EventFacts {
  const body = (payload ?? {}) as Record<string, any>;
  const pull = body.pull_request as Record<string, any> | undefined;
  const issue = body.issue as Record<string, any> | undefined;
  return {
    event: headers.get("x-github-event") ?? "",
    deliveryId: headers.get("x-github-delivery") ?? "",
    hookId: headers.get("x-github-hook-id"),
    action: typeof body.action === "string" ? body.action : null,
    repo: typeof body.repository?.full_name === "string" ? body.repository.full_name : "unknown",
    targetNumber: Number(pull?.number ?? issue?.number ?? 0) || 0,
    headSha: typeof pull?.head?.sha === "string" ? pull.head.sha : null,
    sender: typeof body.sender?.login === "string" ? body.sender.login : null,
  };
}

/**
 * 组装共享的 delivery 处理函数：校验签名与 hook 白名单、解析 payload、路由，再把结果落进
 * deliveries/jobs 表。
 *
 * 签名或白名单不过 → 401，payload 不是 JSON → 400，两者都不写库；被路由忽略的 delivery 仍会
 * 记录，这样同一 delivery 重投时才能认出是重复而不是新的忽略。
 */
export function createDeliveryHandler(options: {
  config: Config;
  db: Database;
  logger: Logger;
  secret: string;
  now?: () => number;
}): DeliveryHandler {
  const { config, db, logger, secret } = options;
  const now = options.now ?? Date.now;

  return ({ headers, raw }) => {
    const event = headers.get("x-github-event");
    const deliveryId = headers.get("x-github-delivery");
    if (!event || !deliveryId) {
      logger.debug("投递：拒绝，缺少事件或 delivery 头", {
        event,
        deliveryId,
        hookId: headers.get("x-github-hook-id"),
      });
      return { status: 400, body: { error: "missing X-GitHub-Event or X-GitHub-Delivery" } };
    }

    if (!verifySignature(secret, raw, headers.get("x-hub-signature-256"))) {
      logger.warn("投递：拒绝，签名无效", { event, deliveryId });
      return { status: 401, body: { error: "invalid signature" } };
    }

    const allowlist = config.listen.hookIdAllowlist;
    const hookId = headers.get("x-github-hook-id");
    if (allowlist.length > 0 && (!hookId || !allowlist.includes(hookId))) {
      logger.warn("投递：拒绝，hook id 不在 allowlist", { event, deliveryId, hookId });
      return { status: 401, body: { error: "hook id not allowed" } };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      logger.warn("投递：拒绝，payload 不是 JSON", { event, deliveryId });
      return { status: 400, body: { error: "payload is not JSON" } };
    }

    const facts = readEventFacts(headers, payload);
    logger.debug("投递：投递事实已解析", { ...facts, deliveryId, dryRun: config.dryRun });
    const routed = route({
      event: facts.event,
      action: facts.action,
      payload: payload as Record<string, unknown>,
      config,
    });

    if (routed.kind === "none") {
      logger.debug("投递：路由忽略", {
        event: facts.event,
        action: facts.action,
        repo: facts.repo,
        targetNumber: facts.targetNumber,
        deliveryId,
        reason: routed.reason,
        dryRun: config.dryRun,
      });
      // 被忽略的 delivery 也落一条记录：同一 delivery 重投时，它才会被判成 duplicate 而不是再次忽略。
      const isNew = recordDelivery(db, { ...facts, outcome: "ignored", reason: routed.reason }, now());
      logger.info("投递：已忽略", {
        event: facts.event,
        action: facts.action,
        repo: facts.repo,
        deliveryId,
        reason: routed.reason,
      });
      return {
        status: 200,
        body: isNew ? { outcome: "ignored", reason: routed.reason } : { outcome: "duplicate" },
      };
    }

    logger.debug("投递：路由命中", {
      event: facts.event,
      action: facts.action,
      repo: routed.repo,
      targetNumber: routed.targetNumber,
      headSha: routed.headSha,
      deliveryId,
      kind: routed.kind,
      dedupeKey: routed.dedupeKey,
      priority: routed.priority,
      reason: routed.reason,
      dryRun: config.dryRun,
    });

    const decision = handleDelivery(
      db,
      {
        ...facts,
        payload: JSON.stringify(payload),
        queueMax: config.limits.queueMax,
        kind: routed.kind,
        dedupeKey: routed.dedupeKey,
        targetNumber: routed.targetNumber,
        headSha: routed.headSha,
        priority: routed.priority,
      },
      now(),
    );

    logger.debug("投递：入队结果", {
      deliveryId,
      kind: routed.kind,
      dedupeKey: routed.dedupeKey,
      outcome: decision.outcome,
      jobId: decision.job?.id,
      reason: decision.reason,
      queueMax: config.limits.queueMax,
    });

    logger.info("投递：已处理", {
      event: facts.event,
      action: facts.action,
      repo: facts.repo,
      deliveryId,
      outcome: decision.outcome,
      jobId: decision.job?.id,
      reason: decision.reason,
    });

    switch (decision.outcome) {
      case "accepted":
        return { status: 202, body: { outcome: "accepted", job_id: decision.job?.id, kind: decision.job?.kind } };
      case "duplicate":
        return { status: 200, body: { outcome: "duplicate" } };
      case "ignored":
        return { status: 200, body: { outcome: "ignored", reason: decision.reason } };
      case "dropped":
        return { status: 200, body: { outcome: "dropped", reason: decision.reason } };
      default:
        return { status: 200, body: { outcome: decision.outcome } };
    }
  };
}
