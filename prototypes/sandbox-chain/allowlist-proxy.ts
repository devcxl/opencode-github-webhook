import { unlinkSync } from "node:fs";
import http from "node:http";
import net from "node:net";

export interface ProxyEvent {
  kind: "connect" | "http";
  host: string;
  port: number;
  allowed: boolean;
  reason?: "not-allowlisted" | "invalid-authority";
}

export interface AllowlistProxyOptions {
  /** 精确域名，或 `*.example.com` 形式匹配子域；默认全部拒绝。 */
  allowlist: readonly string[];
  hostname?: string;
  port?: number;
  /** 监听 Unix Domain Socket（用于 prepare 容器 --network none + 容器内转发器）。 */
  unix?: string;
  onEvent?: (event: ProxyEvent) => void;
}

export interface AllowlistProxy {
  host: string;
  port: number;
  url: string;
  events: ProxyEvent[];
  close(): Promise<void>;
}

export function isHostAllowlisted(hostname: string, allowlist: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  for (const raw of allowlist) {
    const rule = raw.trim().toLowerCase().replace(/\.$/, "");
    if (!rule) continue;
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(1);
      if (host.length > suffix.length && host.endsWith(suffix)) return true;
    } else if (host === rule) {
      return true;
    }
  }
  return false;
}

function parseAuthority(authority: string | undefined): { host: string; port: number } | null {
  if (!authority) return null;
  let host = "";
  let port = 443;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0) return null;
    host = authority.slice(1, end);
    const rest = authority.slice(end + 1);
    if (rest.startsWith(":")) port = Number(rest.slice(1));
    else if (rest.length > 0) return null;
  } else {
    const first = authority.indexOf(":");
    const last = authority.lastIndexOf(":");
    if (first > 0 && first === last) {
      host = authority.slice(0, last);
      port = Number(authority.slice(last + 1));
    } else if (first < 0) {
      host = authority;
    } else {
      return null;
    }
  }
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: host.toLowerCase(), port };
}

/**
 * 域名白名单 HTTP/HTTPS CONNECT 代理。
 * 只按 CONNECT 目标域名放行，默认拒绝；不检查也看不到 TLS 内容，不持有任何凭据。
 */
export function startAllowlistProxy(options: AllowlistProxyOptions): Promise<AllowlistProxy> {
  const events: ProxyEvent[] = [];
  const sockets = new Set<{ destroy(): void }>();
  const emit = (event: ProxyEvent) => {
    events.push(event);
    try {
      options.onEvent?.(event);
    } catch {
      // 观测回调失败不影响代理本身。
    }
  };

  const server = http.createServer();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  server.on("connect", (req, clientSocket, head) => {
    sockets.add(clientSocket);
    clientSocket.on("close", () => sockets.delete(clientSocket));
    const parsed = parseAuthority(req.url);
    if (!parsed) {
      emit({ kind: "connect", host: req.url ?? "", port: 0, allowed: false, reason: "invalid-authority" });
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const allowed = isHostAllowlisted(parsed.host, options.allowlist);
    emit({
      kind: "connect",
      host: parsed.host,
      port: parsed.port,
      allowed,
      ...(allowed ? {} : { reason: "not-allowlisted" as const }),
    });
    if (!allowed) {
      clientSocket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = net.connect(parsed.port, parsed.host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\nProxy-Agent: ghw-allowlist-proxy\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      }
      upstream.destroy();
    });
    clientSocket.on("error", () => upstream.destroy());
  });

  server.on("request", (req, res) => {
    const rawUrl = req.url ?? "";
    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      emit({ kind: "http", host: rawUrl, port: 0, allowed: false, reason: "invalid-authority" });
      res.writeHead(400, { "content-length": "0", connection: "close" }).end();
      return;
    }
    const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    const allowed = isHostAllowlisted(target.hostname, options.allowlist);
    emit({
      kind: "http",
      host: target.hostname.toLowerCase(),
      port,
      allowed,
      ...(allowed ? {} : { reason: "not-allowlisted" as const }),
    });
    if (!allowed) {
      res.writeHead(403, { "content-length": "0", connection: "close" }).end();
      return;
    }
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: target.host };
    delete headers["proxy-connection"];
    const upstreamReq = http.request(
      {
        hostname: target.hostname,
        port,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-length": "0", connection: "close" });
      res.end();
    });
    req.pipe(upstreamReq);
  });

  const listenHost = options.hostname ?? "127.0.0.1";
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const onListening = () => {
      server.off("error", reject);
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const publicHost = listenHost === "0.0.0.0" ? "127.0.0.1" : listenHost;
      resolve({
        host: options.unix ? "unix" : listenHost,
        port: options.unix ? 0 : port,
        url: options.unix ? `unix://${options.unix}` : `http://${publicHost}:${port}`,
        events,
        close: async () => {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((done) => server.close(() => done()));
          if (options.unix) {
            try {
              unlinkSync(options.unix);
            } catch {
              // 忽略清理失败。
            }
          }
        },
      });
    };
    if (options.unix) server.listen(options.unix, onListening);
    else server.listen(options.port ?? 0, listenHost, onListening);
  });
}
