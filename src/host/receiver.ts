import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { createDeliveryHandler } from "./delivery.ts";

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

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function createReceiver(options: {
  config: Config;
  db: Database;
  logger: Logger;
  secret: string;
  now?: () => number;
}): Receiver {
  const { config, db, logger, secret } = options;
  const { host, port, path } = config.listen;
  // Every ingress (this listener, and later the forward channel) goes through the same function.
  const deliver = createDeliveryHandler({ config, db, logger, secret, ...(options.now ? { now: options.now } : {}) });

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

    const result = deliver({ headers: request.headers, raw });
    return json(result.status, result.body);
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
    if (!config.listen.enabled) return; // the forward channel carries the deliveries instead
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
      if (!config.listen.enabled) {
        logger.info("http ingress disabled by configuration", { hint: "listen.enabled is false" });
        return;
      }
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
