import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { createDeliveryHandler } from "./delivery.ts";

/** 第一条入口的对外形状：绑定端口、重试循环，以及无 socket 也能测的纯请求路径。 */
export interface Receiver {
  /** 实际绑定的端口；socket 不归本实例持有时为 null。 */
  readonly port: number | null;
  readonly listening: boolean;
  /** 启动绑定重试循环。重试按指数退避（design §9.1）。 */
  start(): void;
  stop(): void;
  /** 纯请求处理路径，测试不需要 socket 也能用。 */
  handle(request: Request): Promise<Response>;
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/**
 * 建 HTTP 监听器：把 POST 请求交给共享 delivery handler，绑定失败按指数退避重试。
 * 端口被别的实例占着时只是不监听，不影响 worker 与转发通道。
 */
export function createReceiver(options: {
  config: Config;
  db: Database;
  logger: Logger;
  secret: string;
  now?: () => number;
}): Receiver {
  const { config, db, logger, secret } = options;
  const { host, port, path } = config.listen;
  // 每条入口（本监听器，以及之后的转发通道）都走同一个函数。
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
    // 这几条要记日志：经隧道投错路径的 delivery 否则完全不可见（转发器把状态码报回 GitHub，
    // 但我们的 delivery 表里什么都没有）。
    if (url.pathname !== path) {
      logger.debug("接收器：收到未知路径的请求", {
        path: url.pathname,
        method: request.method,
        event: request.headers.get("x-github-event"),
      });
      return json(404, { error: "not found" });
    }
    if (request.method !== "POST") {
      logger.debug("接收器：收到不支持的方法请求", { path: url.pathname, method: request.method });
      return json(405, { error: "method not allowed", allow: "POST" });
    }

    let raw: Uint8Array;
    try {
      raw = new Uint8Array(await request.arrayBuffer());
    } catch (error) {
      logger.error("接收器：无法读取请求体", { error });
      return json(400, { error: "unreadable body" });
    }

    logger.debug("接收器：收到投递请求", {
      path: url.pathname,
      method: request.method,
      event: request.headers.get("x-github-event"),
      deliveryId: request.headers.get("x-github-delivery"),
      bytes: raw.byteLength,
    });
    const result = deliver({ headers: request.headers, raw });
    logger.debug("接收器：投递已处理", {
      event: request.headers.get("x-github-event"),
      deliveryId: request.headers.get("x-github-delivery"),
      status: result.status,
      outcome: result.body.outcome ?? result.body.error,
    });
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
    if (!config.listen.enabled) return; // delivery 改由转发通道承载
    try {
      server = Bun.serve({ hostname: host, port, fetch: (request) => handle(request).catch(serverError) });
      retryDelay = config.listen.rebindBaseMs;
      bindFailures = 0;
      logger.info("接收器：监听已绑定", { host, port: server.port, path });
    } catch (error) {
      bindFailures += 1;
      // 多个插件实例（每 location 一个）会抢同一个端口；只有前几次失败有意义，其余只会刷屏。
      const details = { host, port, retryInMs: retryDelay, failure: bindFailures, error: (error as Error).message };
      if (bindFailures <= 2) logger.warn("接收器：绑定失败，将重试", details);
      else logger.debug("接收器：再次绑定失败，将重试", details);
      scheduleRetry();
    }
  };

  const serverError = (error: unknown): Response => {
    logger.error("接收器：处理请求时崩溃", { error });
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
        logger.info("接收器：HTTP 入口已按配置关闭", { hint: "listen.enabled is false" });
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
      if (server) logger.debug("接收器：正在停止监听", { host, port: server.port, path });
      server?.stop(true);
      server = null;
    },
    handle,
  };
}
