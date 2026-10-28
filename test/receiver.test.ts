import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/config.ts";
import { computeSignature } from "../src/signature.ts";
import { openDatabase } from "../src/store/db.ts";
import { countQueued } from "../src/store/jobs.ts";
import { createReceiver } from "../src/host/receiver.ts";
import { createLogger } from "../src/log.ts";
import { tempDbPath } from "./helpers.ts";

const SECRET = "test-secret";
const logger = createLogger({ level: "error", write: () => {} });
const PAYLOAD = JSON.stringify({
  action: "opened",
  repository: { full_name: "devcxl/xxxxxxxx" },
  pull_request: {
    number: 7,
    draft: false,
    changed_files: 2,
    additions: 10,
    deletions: 2,
    head: { sha: "abc123", repo: { full_name: "devcxl/xxxxxxxx" } },
  },
  sender: { login: "devcxl", type: "User" },
});

function setup(overrides: Record<string, unknown> = {}) {
  const db = openDatabase(tempDbPath());
  const config = validateConfig({
    listen: { secret: SECRET, port: 0 },
    repos: { "devcxl/xxxxxxxx": {} },
    ...overrides,
  });
  const receiver = createReceiver({ config, db, logger, secret: SECRET });
  return { db, config, receiver };
}

function signedRequest(
  options: {
    body?: string;
    event?: string | null;
    delivery?: string | null;
    signature?: string | null;
    hookId?: string | null;
    path?: string;
    method?: string;
  } = {},
): Request {
  const body = options.body ?? PAYLOAD;
  const headers = new Headers({ "content-type": "application/json" });
  const event = options.event === undefined ? "pull_request" : options.event;
  const delivery = options.delivery === undefined ? "delivery-1" : options.delivery;
  const signature =
    options.signature === undefined ? computeSignature(SECRET, new TextEncoder().encode(body)) : options.signature;
  if (event) headers.set("x-github-event", event);
  if (delivery) headers.set("x-github-delivery", delivery);
  if (signature) headers.set("x-hub-signature-256", signature);
  if (options.hookId) headers.set("x-github-hook-id", options.hookId);
  return new Request(`http://127.0.0.1:8080${options.path ?? "/webhook"}`, {
    method: options.method ?? "POST",
    headers,
    body: options.method === "GET" ? undefined : body,
  });
}

describe("receiver (request path)", () => {
  test("answers /healthz", async () => {
    const { receiver, db } = setup();
    const response = await receiver.handle(new Request("http://127.0.0.1:8080/healthz"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "unbound" });
    db.$client.close();
  });

  test("404 for an unknown path and 405 for the wrong method", async () => {
    const { receiver, db } = setup();
    expect((await receiver.handle(signedRequest({ path: "/nope" }))).status).toBe(404);
    expect((await receiver.handle(signedRequest({ method: "GET" }))).status).toBe(405);
    db.$client.close();
  });

  test("400 when the GitHub headers are missing", async () => {
    const { receiver, db } = setup();
    expect((await receiver.handle(signedRequest({ event: null }))).status).toBe(400);
    expect((await receiver.handle(signedRequest({ delivery: null }))).status).toBe(400);
    db.$client.close();
  });

  test("401 for a bad signature and nothing is enqueued", async () => {
    const { receiver, db } = setup();
    const response = await receiver.handle(signedRequest({ signature: "sha256=deadbeef" }));
    expect(response.status).toBe(401);
    expect(countQueued(db)).toBe(0);
    db.$client.close();
  });

  test("401 for a tampered body", async () => {
    const { receiver, db } = setup();
    const signature = computeSignature(SECRET, new TextEncoder().encode("original"));
    const response = await receiver.handle(signedRequest({ body: PAYLOAD, signature }));
    expect(response.status).toBe(401);
    db.$client.close();
  });

  test("202 plus a review job for a routed delivery", async () => {
    const { receiver, db } = setup();
    const first = await receiver.handle(signedRequest());
    expect(first.status).toBe(202);
    const body = (await first.json()) as { outcome: string; job_id: string; kind: string };
    expect(body.outcome).toBe("accepted");
    expect(body.job_id).toBe("delivery-1");
    expect(body.kind).toBe("review");
    expect(countQueued(db)).toBe(1);

    const second = await receiver.handle(signedRequest());
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ outcome: "duplicate" });
    expect(countQueued(db)).toBe(1);
    db.$client.close();
  });

  test("a repeat of the same business key is reported as ignored", async () => {
    const { receiver, db } = setup();
    await receiver.handle(signedRequest());
    const response = await receiver.handle(signedRequest({ delivery: "delivery-2" }));
    expect(await response.json()).toMatchObject({ outcome: "ignored" });
    expect(countQueued(db)).toBe(1);
    db.$client.close();
  });

  test("an unroutable event is recorded but not queued", async () => {
    const { receiver, db } = setup();
    const response = await receiver.handle(signedRequest({ event: "push", delivery: "delivery-push" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "ignored", reason: "event-not-handled:push" });
    expect(countQueued(db)).toBe(0);
    db.$client.close();
  });

  test("a pull request from an unconfigured repository is ignored", async () => {
    const { receiver, db } = setup();
    const body = PAYLOAD.replace("devcxl/xxxxxxxx", "someone/else");
    const response = await receiver.handle(
      signedRequest({ body, signature: computeSignature(SECRET, new TextEncoder().encode(body)) }),
    );
    expect(await response.json()).toMatchObject({ outcome: "ignored", reason: "repo-not-configured:someone/else" });
    expect(countQueued(db)).toBe(0);
    db.$client.close();
  });

  test("a draft pull request is ignored", async () => {
    const { receiver, db } = setup();
    const body = PAYLOAD.replace('"draft":false', '"draft":true');
    const response = await receiver.handle(
      signedRequest({ body, signature: computeSignature(SECRET, new TextEncoder().encode(body)) }),
    );
    expect(await response.json()).toMatchObject({ outcome: "ignored", reason: "draft" });
    db.$client.close();
  });

  test("400 when the payload is not JSON", async () => {
    const { receiver, db } = setup();
    const body = "not json";
    const response = await receiver.handle(
      signedRequest({ body, signature: computeSignature(SECRET, new TextEncoder().encode(body)) }),
    );
    expect(response.status).toBe(400);
    db.$client.close();
  });

  test("enforces the hook id allowlist when configured", async () => {
    const { receiver, db } = setup({ listen: { secret: SECRET, port: 0, hookIdAllowlist: ["999"] } });
    expect((await receiver.handle(signedRequest())).status).toBe(401);
    expect((await receiver.handle(signedRequest({ hookId: "111" }))).status).toBe(401);
    expect((await receiver.handle(signedRequest({ hookId: "999" }))).status).toBe(202);
    db.$client.close();
  });

  test("drops deliveries when the queue is full", async () => {
    const { receiver, db } = setup({ limits: { queueMax: 1 } });
    await receiver.handle(signedRequest());
    const body = PAYLOAD.replace('"sha":"abc123"', '"sha":"def456"');
    const response = await receiver.handle(
      signedRequest({ body, delivery: "delivery-2", signature: computeSignature(SECRET, new TextEncoder().encode(body)) }),
    );
    expect(await response.json()).toMatchObject({ outcome: "dropped", reason: "queue-full" });
    db.$client.close();
  });
});

describe("receiver (http ingress switch)", () => {
  test("listen.enabled: false never binds, and says so", () => {
    const lines: { msg: string }[] = [];
    const db = openDatabase(tempDbPath());
    const config = validateConfig({
      listen: { secret: SECRET, port: 0, enabled: false },
      repos: { "devcxl/xxxxxxxx": {} },
    });
    const receiver = createReceiver({
      config,
      db,
      logger: createLogger({ level: "info", write: (line) => lines.push(JSON.parse(line)) }),
      secret: SECRET,
    });

    receiver.start();

    expect(receiver.listening).toBe(false);
    expect(receiver.port).toBeNull();
    expect(lines.some((line) => line.msg.includes("HTTP 入口已按配置关闭"))).toBe(true);
    expect(lines.some((line) => line.msg.includes("监听已绑定"))).toBe(false);
    expect(lines.some((line) => line.msg.includes("绑定失败"))).toBe(false);
    receiver.stop();
    db.$client.close();
  });
});

describe("receiver (socket)", () => {
  test("binds a real port and serves /healthz over TCP", async () => {
    const { receiver, db } = setup();
    receiver.start();
    const port = receiver.port;
    expect(port).toBeNumber();
    const response = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "listening", port });
    receiver.stop();
    expect(receiver.listening).toBe(false);
    db.$client.close();
  });
});
