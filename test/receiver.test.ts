import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/config.ts";
import { createIngest } from "../src/ingest.ts";
import { createLogger } from "../src/log.ts";
import { computeSignature } from "../src/signature.ts";
import { createReceiver } from "../src/host/receiver.ts";

const SECRET = "test-secret";
const REPO = "devcxl/opencode-github-webhook";
const logger = createLogger({ level: "error", write: () => {} });

function setup(overrides: Record<string, unknown> = {}) {
  const queued: unknown[] = [];
  const config = validateConfig({
    listen: { secret: SECRET, port: 0, enabled: false },
    events: { workflow_run: ["completed"] },
    ...overrides,
  });
  const ingest = createIngest({
    logger,
    secret: SECRET,
    rules: { [REPO]: config.events },
    enqueue: (input) => {
      queued.push(input);
      return { accepted: true, job: { ...input, id: 1, enqueuedAt: 0 } };
    },
  });
  const receiver = createReceiver({ config, logger, ingest });
  return { receiver, queued };
}

describe("receiver", () => {
  test("healthz reports state without auth", async () => {
    const { receiver } = setup();
    const response = await receiver.handle(new Request("http://127.0.0.1:8080/healthz"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "unbound", port: null });
  });

  test("returns 404 for unknown paths and 405 for non-POST webhook requests", async () => {
    const { receiver } = setup();
    expect((await receiver.handle(new Request("http://127.0.0.1:8080/nope"))).status).toBe(404);
    expect((await receiver.handle(new Request("http://127.0.0.1:8080/webhook"))).status).toBe(405);
  });

  test("verifies and enqueues a signed POST", async () => {
    const { receiver, queued } = setup();
    const body = JSON.stringify({
      action: "completed",
      repository: { full_name: REPO },
      sender: { login: "alice" },
    });
    const raw = new TextEncoder().encode(body);
    const response = await receiver.handle(
      new Request("http://127.0.0.1:8080/webhook", {
        method: "POST",
        headers: {
          "x-github-event": "workflow_run",
          "x-github-delivery": "d-1",
          "x-hub-signature-256": computeSignature(SECRET, raw),
        },
        body,
      }),
    );
    expect(response.status).toBe(202);
    expect(queued).toHaveLength(1);
  });

  test("rejects a bad signature", async () => {
    const { receiver } = setup();
    const response = await receiver.handle(
      new Request("http://127.0.0.1:8080/webhook", {
        method: "POST",
        headers: {
          "x-github-event": "workflow_run",
          "x-github-delivery": "d-1",
          "x-hub-signature-256": "sha256=bad",
        },
        body: "{}",
      }),
    );
    expect(response.status).toBe(401);
  });
});
