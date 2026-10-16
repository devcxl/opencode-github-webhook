import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { route } from "../core/router/route.ts";
import { verifySignature } from "../core/signature.ts";
import { handleDelivery, recordDelivery } from "../core/store/jobs.ts";

/**
 * The one place where a delivery becomes a job (design §6, ticket #23).
 *
 * A delivery can arrive over the HTTP listener or over the forward channel's WebSocket. Both hand
 * it here as "bytes plus the GitHub headers", so the signature check, the hook allowlist, routing
 * and idempotency exist once and cannot drift between the two ingresses.
 *
 * Synchronous on purpose: everything it does is local — verify, parse, route, one SQLite write.
 */

/** A delivery as it was received, whatever carried it. */
export interface RawDelivery {
  headers: Headers;
  raw: Uint8Array;
}

export interface DeliveryResult {
  status: number;
  body: Record<string, unknown>;
}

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
      return { status: 400, body: { error: "missing X-GitHub-Event or X-GitHub-Delivery" } };
    }

    if (!verifySignature(secret, raw, headers.get("x-hub-signature-256"))) {
      logger.warn("rejected delivery: bad signature", { event, deliveryId });
      return { status: 401, body: { error: "invalid signature" } };
    }

    const allowlist = config.listen.hookIdAllowlist;
    const hookId = headers.get("x-github-hook-id");
    if (allowlist.length > 0 && (!hookId || !allowlist.includes(hookId))) {
      logger.warn("rejected delivery: hook id not allowed", { event, deliveryId, hookId });
      return { status: 401, body: { error: "hook id not allowed" } };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      logger.warn("rejected delivery: payload is not JSON", { event, deliveryId });
      return { status: 400, body: { error: "payload is not JSON" } };
    }

    const facts = readEventFacts(headers, payload);
    const routed = route({
      event: facts.event,
      action: facts.action,
      payload: payload as Record<string, unknown>,
      config,
    });

    if (routed.kind === "none") {
      const isNew = recordDelivery(db, { ...facts, outcome: "ignored", reason: routed.reason }, now());
      logger.info("delivery ignored", {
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

    logger.info("delivery handled", {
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
