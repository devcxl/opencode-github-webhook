import { describe, expect, test } from "bun:test";
import { createLogger } from "../src/core/log.ts";
import { validateConfig } from "../src/core/config.ts";
import { computeSignature } from "../src/core/signature.ts";
import { openDatabase } from "../src/core/store/db.ts";
import { countQueued } from "../src/core/store/jobs.ts";
import { createReceiver } from "../src/host/receiver.ts";
import { tempDbPath } from "./helpers.ts";

const SECRET = "test-secret";
const PAYLOAD = JSON.stringify({
  action: "opened",
  repository: { full_name: "devcxl/xxxxxxxx" },
  pull_request: { number: 7, head: { sha: "abc123" } },
  sender: { login: "devcxl" },
});

function setup(overrides: Record<string, unknown> = {}) {
  const db = openDatabase(tempDbPath());
  const config = validateConfig({ listen: { secret: SECRET, port: 0 }, ...overrides });
  const logger = createLogger({ level: "error", write: () => {} });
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
  const signature = options.signature === undefined ? computeSignature(SECRET, new TextEncoder().encode(body)) : options.signature;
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
    db.close();
  });

  test("404 for an unknown path and 405 for the wrong method", async () => {
    const { receiver, db } = setup();
    expect((await receiver.handle(signedRequest({ path: "/nope" }))).status).toBe(404);
    expect((await receiver.handle(signedRequest({ method: "GET" }))).status).toBe(405);
    db.close();
  });

  test("400 when the GitHub headers are missing", async () => {
    const { receiver, db } = setup();
    expect((await receiver.handle(signedRequest({ event: null }))).status).toBe(400);
    expect((await receiver.handle(signedRequest({ delivery: null }))).status).toBe(400);
    db.close();
  });

  test("401 for a bad signature and nothing is enqueued", async () => {
    const { receiver, db } = setup();
    const response = await receiver.handle(signedRequest({ signature: "sha256=deadbeef" }));
    expect(response.status).toBe(401);
    expect(countQueued(db)).toBe(0);
    db.close();
  });

  test("401 for a tampered body", async () => {
    const { receiver, db } = setup();
    const signature = computeSignature(SECRET, new TextEncoder().encode("original"));
    const response = await receiver.handle(signedRequest({ body: PAYLOAD, signature }));
    expect(response.status).toBe(401);
    db.close();
  });

  test("202 plus a job id for a valid delivery, 200 duplicate for a repeat", async () => {
    const { receiver, db } = setup();
    const first = await receiver.handle(signedRequest());
    expect(first.status).toBe(202);
    const body = (await first.json()) as { outcome: string; job_id: string; kind: string };
    expect(body.outcome).toBe("accepted");
    expect(body.job_id).toBe("delivery-1");
    expect(body.kind).toBe("unknown");
    expect(countQueued(db)).toBe(1);

    const second = await receiver.handle(signedRequest());
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ outcome: "duplicate" });
    expect(countQueued(db)).toBe(1);
    db.close();
  });

  test("reports a business-key duplicate as ignored", async () => {
    const { receiver, db } = setup();
    await receiver.handle(signedRequest());
    const response = await receiver.handle(signedRequest({ delivery: "delivery-2" }));
    expect(await response.json()).toMatchObject({ outcome: "ignored" });
    expect(countQueued(db)).toBe(1);
    db.close();
  });

  test("400 when the payload is not JSON", async () => {
    const { receiver, db } = setup();
    const body = "not json";
    const response = await receiver.handle(
      signedRequest({ body, signature: computeSignature(SECRET, new TextEncoder().encode(body)) }),
    );
    expect(response.status).toBe(400);
    db.close();
  });

  test("enforces the hook id allowlist when configured", async () => {
    const { receiver, db } = setup({ listen: { secret: SECRET, port: 0, hookIdAllowlist: ["999"] } });
    expect((await receiver.handle(signedRequest())).status).toBe(401);
    expect((await receiver.handle(signedRequest({ hookId: "111" }))).status).toBe(401);
    expect((await receiver.handle(signedRequest({ hookId: "999" }))).status).toBe(202);
    db.close();
  });

  test("drops deliveries when the queue is full", async () => {
    const { receiver, db } = setup({ limits: { queueMax: 1 } });
    await receiver.handle(signedRequest());
    const response = await receiver.handle(signedRequest({ delivery: "delivery-2" }));
    expect(await response.json()).toMatchObject({ outcome: "dropped", reason: "queue-full" });
    db.close();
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
    db.close();
  });
});
