import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/config.ts";
import { createGitHubClient } from "../src/github/client.ts";
import { createIngest } from "../src/ingest.ts";
import { createLogger } from "../src/log.ts";
import { computeSignature } from "../src/signature.ts";
import { createForwardChannel, type ForwardFrame } from "../src/host/forward-channel.ts";

/**
 * 转发通道：插件创建 dev webhook、拨通 WebSocket、把帧交给 ingest，并回写 receipt。
 * 用本地 WebSocket server 顶替 GitHub forwarder，走真实拨号与帧编解码。
 */

const SECRET = "test-secret";
const REPO = "devcxl/opencode-github-webhook";
const TOKEN = "ghp_test_token";
const logger = createLogger({ level: "error", write: () => {} });

const PAYLOAD = JSON.stringify({
  action: "completed",
  repository: { full_name: REPO },
  sender: { login: "alice" },
  workflow_run: { name: "CI", conclusion: "success" },
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function startWebhookServer() {
  const receipts: { Status: number; Body: string }[] = [];
  const sockets: { send(data: string): void; close(code?: number, reason?: string): void }[] = [];
  let auth = "";
  const server = Bun.serve({
    port: 0,
    fetch(request, self) {
      auth = request.headers.get("authorization") ?? "";
      if (self.upgrade(request)) return undefined;
      return new Response("expected a websocket", { status: 400 });
    },
    websocket: {
      open(socket) {
        sockets.push(socket);
      },
      message(_socket, message) {
        receipts.push(JSON.parse(String(message)) as { Status: number; Body: string });
      },
    },
  });
  return {
    wsUrl: `ws://127.0.0.1:${server.port}/`,
    auth: () => auth,
    receipts,
    send: (frame: ForwardFrame) => sockets.forEach((socket) => socket.send(JSON.stringify(frame))),
    close: () => server.stop(true),
    connections: () => sockets.length,
  };
}

function frame(overrides: { deliveryId?: string; hookId?: string; body?: string } = {}): ForwardFrame {
  const body = overrides.body ?? PAYLOAD;
  return {
    Header: {
      "x-github-event": ["workflow_run"],
      "x-github-delivery": [overrides.deliveryId ?? "delivery-1"],
      "x-github-hook-id": [overrides.hookId ?? "42"],
      "x-hub-signature-256": [computeSignature(SECRET, new TextEncoder().encode(body))],
    },
    Body: Buffer.from(body, "utf8").toString("base64"),
  };
}

function setup(options: { hookStatus?: number; allowlist?: string[] } = {}) {
  const server = startWebhookServer();
  const calls: { method: string; path: string }[] = [];
  const queued: unknown[] = [];
  const config = validateConfig({
    listen: {
      secret: SECRET,
      enabled: false,
      port: 0,
      ...(options.allowlist ? { hookIdAllowlist: options.allowlist } : {}),
    },
    forward: { enabled: true },
    repos: { [REPO]: { workflow_run: ["completed"] } },
  });
  const rules = { [REPO]: { workflow_run: ["completed"] } };
  const ingest = createIngest({
    logger,
    rules,
    enqueue: (input) => {
      queued.push(input);
      return { accepted: true, job: { ...input, id: 1, enqueuedAt: 0 } };
    },
  });
  const github = createGitHubClient({
    apiBase: "https://api.github.com",
    token: TOKEN,
    logger,
    sleep: async () => {},
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";
      const path = new URL(String(url)).pathname;
      calls.push({ method, path });
      if (method === "GET" && path.endsWith("/hooks")) return Response.json([]);
      if (method === "POST" && path.endsWith("/hooks")) {
        if (options.hookStatus && options.hookStatus !== 200) {
          return Response.json({ message: "forbidden" }, { status: options.hookStatus });
        }
        return Response.json({ id: 42, ws_url: server.wsUrl });
      }
      if (method === "PATCH" && path.endsWith("/hooks/42")) return Response.json({ id: 42, active: true });
      if (method === "DELETE" && path.endsWith("/hooks/42")) return new Response(null, { status: 204 });
      return Response.json({});
    },
  });
  const channel = createForwardChannel({ config, logger, github, token: TOKEN, rules, ingest });
  return { server, calls, queued, channel };
}

describe("forward channel", () => {
  test("creates and activates a dev webhook, delivers frames, and removes the hook on stop", async () => {
    const { server, calls, queued, channel } = setup({ allowlist: ["10"] });
    try {
      channel.start();
      await waitFor(() => server.connections() > 0 && channel.status()[0]?.state === "connected");
      expect(server.auth()).toBe(TOKEN);
      expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/hooks"))).toBe(true);
      expect(calls.some((c) => c.method === "PATCH" && c.path.endsWith("/hooks/42"))).toBe(true);

      server.send(frame());
      await waitFor(() => server.receipts.length > 0);
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ event: "workflow_run", action: "completed", repo: REPO });
      const receipt = server.receipts[0]!;
      expect(receipt.Status).toBe(202);
      expect(JSON.parse(Buffer.from(receipt.Body, "base64").toString("utf8"))).toMatchObject({
        outcome: "accepted",
      });
    } finally {
      await channel.stop();
      server.close();
    }
    expect(calls.some((c) => c.method === "DELETE" && c.path.endsWith("/hooks/42"))).toBe(true);
    expect(channel.status()[0]?.state).toBe("stopped");
  });

  test("marks the repo unavailable when GitHub rejects webhook creation with 403", async () => {
    const { server, channel } = setup({ hookStatus: 403 });
    try {
      channel.start();
      await waitFor(() => channel.status()[0]?.state === "unavailable");
      expect(channel.status()[0]?.lastError).toContain("403");
      expect(server.connections()).toBe(0);
    } finally {
      await channel.stop();
      server.close();
    }
  });
});
