import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { verifySignature } from "../core/signature.ts";
import { handleDelivery, recordDelivery, type DeliveryDecision } from "../core/store/jobs.ts";
import { route } from "../core/router/route.ts";

export interface Receiver {
  /** Actual bound port, or null while the socket is not held by this instance. */
  readonly port: number | null;
  readonly listening: boolean;
  /** Start the bind attempt loop. Counting of retries is exponential (design §9.1). */
  start(): void;
  stop(): void;
  /** The pure request path, also used by tests without a socket. */
  handle(request: Request): Promise<Response>;
}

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

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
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

export function createReceiver(options: {
  config: Config;
  db: Database;
  logger: Logger;
  secret: string;
  now?: () => number;
}): Receiver {
  const { config, db, logger, secret } = options;
  const now = options.now ?? Date.now;
  const { host, port, path } = config.listen;

  let server: ReturnType<typeof Bun.serve> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = config.listen.rebindBaseMs;
  let stopped = false;
  let bindFailures = 0;

  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/healthz") {
      return json(200, { status: server ? "listening" : "unbound", port: server?.port ?? null });
    }
    // Log these: a tunnelled delivery that lands on the wrong path is invisible otherwise (the
    // forwarder reports the status code back to GitHub, but nothing reaches our delivery table).
    if (url.pathname !== path) {
      logger.debug("request to an unknown path", {
        path: url.pathname,
        method: request.method,
        event: request.headers.get("x-github-event"),
      });
      return json(404, { error: "not found" });
    }
    if (request.method !== "POST") {
      logger.debug("request with an unsupported method", { path: url.pathname, method: request.method });
      return json(405, { error: "method not allowed", allow: "POST" });
    }

    let raw: Uint8Array;
    try {
      raw = new Uint8Array(await request.arrayBuffer());
    } catch (error) {
      logger.error("cannot read request body", { error });
      return json(400, { error: "unreadable body" });
    }

    const event = request.headers.get("x-github-event");
    const deliveryId = request.headers.get("x-github-delivery");
    if (!event || !deliveryId) return json(400, { error: "missing X-GitHub-Event or X-GitHub-Delivery" });

    if (!verifySignature(secret, raw, request.headers.get("x-hub-signature-256"))) {
      logger.warn("rejected delivery: bad signature", { event, deliveryId });
      return json(401, { error: "invalid signature" });
    }

    const allowlist = config.listen.hookIdAllowlist;
    const hookId = request.headers.get("x-github-hook-id");
    if (allowlist.length > 0 && (!hookId || !allowlist.includes(hookId))) {
      logger.warn("rejected delivery: hook id not allowed", { event, deliveryId, hookId });
      return json(401, { error: "hook id not allowed" });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      logger.warn("rejected delivery: payload is not JSON", { event, deliveryId });
      return json(400, { error: "payload is not JSON" });
    }

    const facts = readEventFacts(request.headers, payload);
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
      return isNew
        ? json(200, { outcome: "ignored", reason: routed.reason })
        : json(200, { outcome: "duplicate" });
    }

    const decision: DeliveryDecision = handleDelivery(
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
        return json(202, { outcome: "accepted", job_id: decision.job?.id, kind: decision.job?.kind });
      case "duplicate":
        return json(200, { outcome: "duplicate" });
      case "ignored":
        return json(200, { outcome: "ignored", reason: decision.reason });
      case "dropped":
        return json(200, { outcome: "dropped", reason: decision.reason });
      default:
        return json(200, { outcome: decision.outcome });
    }
  };

  const scheduleRetry = () => {
    if (stopped || retryTimer) return;
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, config.listen.rebindMaxMs);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      tryBind();
    }, delay);
  };

  const tryBind = () => {
    if (stopped || server) return;
    try {
      server = Bun.serve({ hostname: host, port, fetch: (request) => handle(request).catch(serverError) });
      retryDelay = config.listen.rebindBaseMs;
      bindFailures = 0;
      logger.info("listener bound", { host, port: server.port, path });
    } catch (error) {
      bindFailures += 1;
      // Several plugin instances (one per location) race for the same port; only the first few
      // failures are interesting, the rest would just flood the log.
      const details = { host, port, retryInMs: retryDelay, failure: bindFailures, error: (error as Error).message };
      if (bindFailures <= 2) logger.warn("listener bind failed; will retry", details);
      else logger.debug("listener bind failed again; will retry", details);
      scheduleRetry();
    }
  };

  const serverError = (error: unknown): Response => {
    logger.error("receiver crashed while handling a request", { error });
    return json(500, { error: "internal error" });
  };

  return {
    get port() {
      return server?.port ?? null;
    },
    get listening() {
      return server !== null;
    },
    start() {
      stopped = false;
      tryBind();
    },
    stop() {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      server?.stop(true);
      server = null;
    },
    handle,
  };
}
