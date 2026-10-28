import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/config.ts";
import { createGitHubClient } from "../src/github/client.ts";
import { createLogger } from "../src/log.ts";
import { computeSignature } from "../src/signature.ts";
import { openDatabase } from "../src/store/db.ts";
import { listJobs } from "../src/store/jobs.ts";
import { createForwardChannel, type ForwardFrame } from "../src/host/forward-channel.ts";
import { createReceiver } from "../src/host/receiver.ts";
import { tempDbPath } from "./helpers.ts";

/**
 * forward channel（ticket #25）：插件创建 dev webhook、拨通 WebSocket、经共用的 delivery handler 把每
 * 个 frame 变成 job，再写回 receipt。
 *
 * 这里跑的是真实传输：一个本地 WebSocket server 顶替 GitHub 的 forwarder，所以测试走的是真实的拨号、
 * frame 和 receipt，而不是 mock 出来的 socket。
 */

const SECRET = "test-secret";
const REPO = "devcxl/xxxxxxxx";
const TOKEN = "ghp_test_token";
const logger = createLogger({ level: "error", write: () => {} });
const PAYLOAD = JSON.stringify({
  action: "opened",
  repository: { full_name: REPO },
  pull_request: {
    number: 7,
    draft: false,
    changed_files: 2,
    additions: 10,
    deletions: 2,
    head: { sha: "abc123", repo: { full_name: REPO } },
  },
  sender: { login: "devcxl", type: "User" },
});

interface Step {
  kind: "connect" | "close" | "patch" | "delete" | "create";
  detail?: string;
}

/** GitHub 转发服务的本地替身：接受拨号并记录 frame。 */
function startWebhookServer() {
  const steps: Step[] = [];
  const receipts: { Status: number; Body: string }[] = [];
  const sockets: { send(data: string): void; close(code?: number, reason?: string): void; terminate(): void }[] = [];
  // Authorization 出现在握手请求上，runtime 会在 `open` 之前处理它。
  const pendingAuth: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request, self) {
      pendingAuth.push(request.headers.get("authorization") ?? "");
      if (self.upgrade(request)) return undefined;
      return new Response("expected a websocket", { status: 400 });
    },
    websocket: {
      open(socket) {
        sockets.push(socket);
        steps.push({ kind: "connect", detail: pendingAuth.shift() ?? "" });
      },
      message(_socket, message) {
        receipts.push(JSON.parse(String(message)) as { Status: number; Body: string });
      },
      close() {
        steps.push({ kind: "close" });
      },
    },
  });
  return {
    wsUrl: `ws://127.0.0.1:${server.port}/`,
    steps,
    receipts,
    send: (frame: ForwardFrame) => sockets.forEach((socket) => socket.send(JSON.stringify(frame))),
    /** 发送任意形状，用来验证 parser 能容忍什么。 */
    sendRaw: (value: unknown) => sockets.forEach((socket) => socket.send(JSON.stringify(value))),
    /** 按网络故障的方式断开，让客户端看到异常关闭。 */
    drop: () => sockets.forEach((socket) => socket.terminate()),
    /** 服务端礼貌关闭：channel 不得与之对抗。 */
    closeClean: () => sockets.forEach((socket) => socket.close(1000, "done")),
    close: () => server.stop(true),
    connections: () => sockets.length,
  };
}

function frame(options: { body?: string; event?: string; deliveryId?: string; hookId?: string; signature?: string | null } = {}): ForwardFrame {
  const body = options.body ?? PAYLOAD;
  const header: Record<string, string[]> = {
    "x-github-event": [options.event ?? "pull_request"],
    "x-github-delivery": [options.deliveryId ?? "delivery-1"],
    "x-github-hook-id": [options.hookId ?? "42"],
    "content-type": ["application/json"],
  };
  const signature = options.signature === undefined ? computeSignature(SECRET, new TextEncoder().encode(body)) : options.signature;
  if (signature) header["x-hub-signature-256"] = [signature];
  return { Header: header, Body: Buffer.from(body, "utf8").toString("base64") };
}

/**
 * 位置参数依次为：hooks（GET /hooks 的返回，或一个表示列表失败的 Error）、deleteFailures（9 表示
 * DELETE 一律 404）、hookStatus、now、patchStatus。
 */
function setup(
  overrides: Record<string, unknown> = {},
  hooks: { id: number; config: { url: string } }[] | Error = [],
  deleteFailures: number = 0,
  hookStatus: number = 200,
  now: () => number = Date.now,
  patchStatus: number = 200,
) {
  const existingHooks = hooks;
  const lines: { level: string; msg: string }[] = [];
  const db = openDatabase(tempDbPath());
  const config = validateConfig({
    dryRun: false,
    listen: { secret: SECRET, port: 0 },
    repos: { [REPO]: {} },
    ...overrides,
  });
  const server = startWebhookServer();
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const github = createGitHubClient({
    apiBase: "https://api.github.com",
    token: TOKEN,
    logger,
    sleep: async () => {},
    fetchImpl: async (url, init) => {
      const method = init?.method ?? "GET";
      const path = new URL(String(url)).pathname;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, path, ...(body ? { body } : {}) });
      if (method === "POST" && path.endsWith("/hooks")) {
        server.steps.push({ kind: "create" });
        if (hookStatus !== 200) return Response.json({ message: "you do not have access to this feature" }, { status: hookStatus });
        return Response.json({ id: 42, url: `https://api.github.com/repos/${REPO}/hooks/42`, ws_url: server.wsUrl });
      }
      if (method === "PATCH" && path.endsWith("/hooks/42")) {
        server.steps.push({ kind: "patch" });
        if (patchStatus !== 200) {
          return Response.json({ message: "you do not have access to this feature" }, { status: patchStatus });
        }
        return Response.json({ id: 42, active: true });
      }
      if (method === "GET" && path.endsWith("/hooks")) {
        if (existingHooks instanceof Error) return Response.json({ message: existingHooks.message }, { status: 500 });
        return Response.json(existingHooks);
      }
      if (method === "DELETE" && path.includes("/hooks/")) {
        const hookId = Number(path.split("/").pop());
        server.steps.push({ kind: "delete", detail: String(hookId) });
        if (deleteFailures === 9) return Response.json({ message: "Not Found" }, { status: 404 });
        if (deleteFailures > 0) {
          deleteFailures -= 1;
          return Response.json({ message: "cleanup refused" }, { status: 500 });
        }
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    },
  });
  const channel = createForwardChannel({
    config,
    db,
    logger: createLogger({ level: "info", write: (line) => lines.push(JSON.parse(line)) }),
    github,
    secret: SECRET,
    token: TOKEN,
    reconnectBaseMs: 20,
    reconnectMaxMs: 60,
    now,
  });
  return { db, config, channel, server, calls, lines };
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("forward channel", () => {
  test("creates the dev webhook, dials it with the token, activates after connecting, and queues the frame", async () => {
    const { db, channel, server, calls } = setup();

    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");
    await waitFor(() => server.steps.some((step) => step.kind === "patch"), "the hook to be activated");

    // hook 创建时是未激活的，订阅的是我们路由的事件，并带着我们的 secret。
    const created = calls.find((call) => call.method === "POST" && call.path === `/repos/${REPO}/hooks`);
    expect(created).toBeDefined();
    expect(created!.body).toMatchObject({
      name: "cli",
      events: ["pull_request", "issues"],
      active: false,
      config: { content_type: "json", insecure_ssl: "0", secret: SECRET },
    });
    // 拨号带上我们的身份，激活只发生在 socket 建立之后。
    expect(server.steps.find((step) => step.kind === "connect")!.detail).toBe(TOKEN);
    expect(server.steps.findIndex((step) => step.kind === "patch")).toBeGreaterThan(
      server.steps.findIndex((step) => step.kind === "connect"),
    );

    server.send(frame());
    await waitFor(() => listJobs(db).length === 1, "the delivery to become a job");

    const job = listJobs(db)[0]!;
    expect(job).toMatchObject({ kind: "review", repo: REPO, targetNumber: 7, headSha: "abc123", deliveryId: "delivery-1" });
    await waitFor(() => server.receipts.length === 1, "the receipt to come back");
    expect(server.receipts[0]!.Status).toBe(202);
    expect(JSON.parse(Buffer.from(server.receipts[0]!.Body, "base64").toString("utf8"))).toMatchObject({
      outcome: "accepted",
      kind: "review",
    });
    expect(channel.status()[0]).toMatchObject({ repo: REPO, hookId: 42, state: "connected", received: 1, lastEvent: "pull_request" });

    await channel.stop();
    server.close();
    db.$client.close();
  });

  test("an unsigned frame is refused: no job, and the receipt says 401", async () => {
    const { db, channel, server } = setup();
    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");

    server.send(frame({ signature: null }));

    await waitFor(() => server.receipts.length === 1, "the receipt to come back");
    expect(server.receipts[0]!.Status).toBe(401);
    expect(listJobs(db)).toHaveLength(0);
    expect(channel.status()[0]!.lastError).toBe("401 invalid signature");

    await channel.stop();
    server.close();
    db.$client.close();
  });

  test("the same delivery over the channel and over HTTP is one job, not two", async () => {
    const { db, config, channel, server } = setup();
    const receiver = createReceiver({ config, db, logger, secret: SECRET });
    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");

    server.send(frame());
    await waitFor(() => listJobs(db).length === 1, "the first delivery to become a job");
    const headers = new Headers({
      "x-github-event": "pull_request",
      "x-github-delivery": "delivery-1",
      "x-hub-signature-256": computeSignature(SECRET, new TextEncoder().encode(PAYLOAD)),
      "content-type": "application/json",
    });
    const response = await receiver.handle(
      new Request("http://127.0.0.1:8080/webhook", { method: "POST", headers, body: PAYLOAD }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "duplicate" });
    expect(listJobs(db)).toHaveLength(1);

    await channel.stop();
    server.close();
    db.$client.close();
  });

  test("an allowlist that does not name our own hook still lets its deliveries through", async () => {
    const { db, channel, server, calls } = setup({
      listen: { secret: SECRET, port: 0, hookIdAllowlist: ["999"] },
    });
    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");

    server.send(frame({ hookId: "42" }));

    await waitFor(() => listJobs(db).length === 1, "the delivery to become a job");
    expect(calls.some((call) => call.path.endsWith("/hooks"))).toBe(true);

    await channel.stop();
    server.close();
    db.$client.close();
  });

  test("sweeps the dev webhooks an earlier run left behind, and deletes its own on stop", async () => {
    const { db, channel, server, calls } = setup({}, [
      { id: 7001, config: { url: "https://webhook-forwarder.github.com/hook" } },
      { id: 7002, config: { url: "https://webhook-forwarder.github.com/hook" } },
      // 别人自己的 webhook（隧道、真实 hook）：不该由我们删除。
      { id: 7003, config: { url: "https://example.test/webhook" } },
    ]);

    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");

    const deletions = server.steps.filter((step) => step.kind === "delete").map((step) => step.detail);
    expect(deletions).toContain("7001");
    expect(deletions).toContain("7002");
    expect(deletions).not.toContain("7003");
    expect(channel.status()[0]!.staleDeleted).toBe(2);
    // 先清扫、后创建：我们新建的 hook 永远不会成为清扫的牺牲品。
    const kinds = server.steps.map((step) => step.kind);
    expect(kinds.indexOf("delete")).toBeLessThan(kinds.indexOf("create"));

    await channel.stop();
    await waitFor(() => server.steps.filter((step) => step.kind === "delete").length === 3, "our hook to be deleted");
    expect(server.steps.filter((step) => step.kind === "delete").map((step) => step.detail)).toContain("42");
    expect(channel.status()[0]!.state).toBe("stopped");
    expect(calls.some((call) => call.method === "GET" && call.path.endsWith("/hooks"))).toBe(true);
    server.close();
    db.$client.close();
  });

  test("a sweep that cannot list hooks is logged and does not stop the channel", async () => {
    const { db, channel, server, lines } = setup({}, new Error("list exploded"));

    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");

    // channel 仍然起来了（验收标准是"降级，不崩溃"），而且失败声张得很响。
    expect(channel.status()[0]).toMatchObject({ state: "connected", hookId: 42, staleDeleted: 0 });
    expect(lines.some((line) => line.level === "warn" && line.msg.includes("无法列出 hook 供清扫"))).toBe(true);

    await channel.stop();
    server.close();
    db.$client.close();
  });

  test("a cleanup that fails is only logged", async () => {
    const { db, channel, server } = setup({}, [], 1);

    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");
    await channel.stop();

    expect(server.steps.filter((step) => step.kind === "delete").map((step) => step.detail)).toContain("42");
    expect(channel.status()[0]!.state).toBe("stopped");
    server.close();
    db.$client.close();
  });

  test("an abnormal disconnect is retried with backoff, and events keep flowing after the reconnect", async () => {
    const { db, channel, server } = setup();
    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");

    server.drop();
    await waitFor(() => server.connections() === 2, "the channel to reconnect");
    await waitFor(() => channel.status()[0]!.state === "connected", "the reconnect to settle");

    server.send(frame({ deliveryId: "delivery-after-reconnect" }));
    await waitFor(() => listJobs(db).length === 1, "the delivery after the reconnect to become a job");
    expect(listJobs(db)[0]!.deliveryId).toBe("delivery-after-reconnect");
    expect(channel.status()[0]!.received).toBe(1);

    await channel.stop();
    server.close();
    db.$client.close();
  });

  test("a clean server-side close is not fought: no reconnect, state stopped", async () => {
    const { db, channel, server } = setup();
    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");

    server.closeClean();
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(server.connections()).toBe(1);
    expect(channel.status()[0]!.state).toBe("stopped");
    server.close();
    db.$client.close();
  });

  test("a 403 from the forwarding feature marks the repository unavailable and stops retrying", async () => {
    const { db, channel, calls } = setup({}, [], 0, 403);

    channel.start();
    await waitFor(() => channel.status()[0]!.state === "unavailable", "the channel to give up");
    const afterGiveUp = calls.length;
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(calls).toHaveLength(afterGiveUp);
    expect(channel.status()[0]!.lastError).toContain("403");
    db.$client.close();
  });

  test("status carries the last event and when it arrived", async () => {
    const { db, channel, server } = setup({}, [], 0, 200, () => 1_700_000_000_000);
    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");

    server.send(frame());

    await waitFor(() => channel.status()[0]!.received === 1, "the frame to be counted");
    expect(channel.status()[0]).toMatchObject({
      lastEvent: "pull_request",
      lastEventAt: 1_700_000_000_000,
      lastError: null,
    });
    await channel.stop();
    server.close();
    db.$client.close();
  });

  test("the token and the webhook secret never reach the log", async () => {
    const { db, channel, server, lines } = setup({ listen: { secret: SECRET, port: 0, hookIdAllowlist: ["999"] } });
    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");
    server.send(frame());
    await waitFor(() => channel.status()[0]!.received === 1, "the frame to be handled");

    const text = JSON.stringify(lines);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(SECRET);
    expect(lines.some((line) => line.msg.includes("hook id 加入配置的 allowlist"))).toBe(true);

    await channel.stop();
    server.close();
    db.$client.close();
  });

  test("a frame spelled with different key casing is still understood", async () => {
    // 实测证据：第一个真实 frame 并不正好用 `Header`/`Body`。Go 客户端按大小写不敏感解码，
    // 所以我们的 parser 不能依赖某一种拼写。
    const { db, channel, server } = setup();
    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");

    const english = frame();
    server.sendRaw({ header: english.Header!, body: english.Body! });
    await waitFor(() => listJobs(db).length === 1, "the delivery to become a job");
    await waitFor(() => server.receipts.length === 1, "the receipt to come back");

    expect(server.receipts[0]!.Status).toBe(202);
    expect(channel.status()[0]!.received).toBe(1);
    await channel.stop();
    server.close();
    db.$client.close();
  });

  test("a hook GitHub already removed is not an error (cleaning up twice is safe)", async () => {
    // 实测证据：以 1000 关闭 socket 会让 GitHub 自己丢掉 dev webhook，
    // 于是我们的 DELETE 拿到 404——这是正常路径，不是失败。
    const { db, channel, server, lines } = setup(
      {},
      [{ id: 7001, config: { url: "https://webhook-forwarder.github.com/hook" } }],
      9, // 每个 DELETE 都答 404
    );

    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");
    await channel.stop();

    expect(channel.status()[0]!.state).toBe("stopped");
    expect(channel.status()[0]!.staleDeleted).toBe(1);
    expect(lines.some((line) => line.level === "warn" && line.msg.includes("无法删除 dev webhook"))).toBe(false);
    expect(lines.some((line) => line.msg.includes("已释放 dev webhook"))).toBe(true);
    server.close();
    db.$client.close();
  });

  test("stopping while the channel is waiting out a reconnect still deletes the hook", async () => {
    // 此时 socket 已经没了，所以只有当 stop() 依据它对 hook 的记录、而不是依据活着的连接来删除 hook
    // 时，hook 才会被移除。
    const { db, channel, server } = setup();
    channel.start();
    await waitFor(() => server.connections() === 1, "the channel to connect");
    await waitFor(() => channel.status()[0]!.state === "connected", "the hook to be activated");

    server.drop();
    await channel.stop();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(server.steps.filter((step) => step.kind === "delete").map((step) => step.detail)).toContain("42");
    expect(server.connections()).toBe(1); // 挂起的重连被取消，而不是被执行
    expect(channel.status()[0]!.state).toBe("stopped");
    server.close();
    db.$client.close();
  });

  test("a 403 while activating the hook is reported as unavailable, not as starting forever", async () => {
    const { db, channel, server } = setup({}, [], 0, 200, () => Date.now(), 403);

    channel.start();
    await waitFor(() => channel.status()[0]!.state === "unavailable", "the channel to give up");

    expect(channel.status()[0]!.lastError).toContain("403");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(server.connections()).toBe(1); // 没有重连循环
    server.close();
    db.$client.close();
  });

  test("dry run never touches the repository: no hook is created", async () => {
    const { db, channel, calls } = setup({ dryRun: true });

    channel.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(calls).toHaveLength(0);
    expect(channel.status()[0]).toMatchObject({ state: "stopped", hookId: null });
    db.$client.close();
  });

  test("a disabled channel does nothing at all", async () => {
    const { db, channel, calls } = setup({ forward: { enabled: false } });

    channel.start();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(calls).toHaveLength(0);
    expect(channel.status()[0]!.state).toBe("disabled");
    db.$client.close();
  });
});
