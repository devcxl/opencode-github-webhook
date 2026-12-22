import { describe, expect, test } from "bun:test";
import { createIngest, type RawDelivery } from "../src/ingest.ts";
import { createLogger } from "../src/log.ts";
import { computeSignature } from "../src/signature.ts";

const SECRET = "test-secret";
const REPO = "devcxl/opencode-github-webhook";
const logger = createLogger({ level: "error", write: () => {} });

function delivery(
  payload: Record<string, unknown>,
  options: {
    event?: string;
    deliveryId?: string;
    hookId?: string;
    secret?: string;
    signature?: string | null;
    raw?: string;
  } = {},
): RawDelivery {
  const rawText = options.raw ?? JSON.stringify(payload);
  const raw = new TextEncoder().encode(rawText);
  const headers = new Headers({
    "x-github-event": options.event ?? "workflow_run",
    "x-github-delivery": options.deliveryId ?? "delivery-1",
  });
  if (options.hookId) headers.set("x-github-hook-id", options.hookId);
  const signature =
    options.signature === undefined ? computeSignature(options.secret ?? SECRET, raw) : options.signature;
  if (signature) headers.set("x-hub-signature-256", signature);
  return { headers, raw };
}

const payload = {
  action: "completed",
  repository: { full_name: REPO },
  sender: { login: "alice" },
  workflow_run: { name: "CI", conclusion: "success", html_url: "https://example.test/run/1" },
};

function setup(options: { secret?: string | null; rules?: Record<string, Record<string, string[]>>; allowlist?: string[] } = {}) {
  const queued: unknown[] = [];
  let full = false;
  const ingest = createIngest({
    logger,
    ...(options.secret === null ? {} : { secret: options.secret ?? SECRET }),
    rules: options.rules ?? { [REPO]: { workflow_run: ["completed"] } },
    ...(options.allowlist ? { hookIdAllowlist: options.allowlist } : {}),
    enqueue: (input) => {
      if (full) return { accepted: false, reason: "queue-full" };
      queued.push(input);
      return { accepted: true, job: { ...input, id: 1, enqueuedAt: 0 } };
    },
  });
  return { ingest, queued, setFull: (value: boolean) => (full = value) };
}

describe("ingest", () => {
  test("accepts a signed, matching HTTP delivery and enqueues it", () => {
    const { ingest, queued } = setup();
    const result = ingest.deliver(delivery(payload));
    expect(result.status).toBe(202);
    expect(result.body.outcome).toBe("accepted");
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ event: "workflow_run", action: "completed", repo: REPO, sender: "alice" });
  });

  test("HTTP rejects missing headers, bad signatures, missing secret and invalid JSON", () => {
    const { ingest } = setup();
    const missing = new Headers({ "x-github-event": "workflow_run" });
    expect(ingest.deliver({ headers: missing, raw: new TextEncoder().encode("{}") }).status).toBe(400);
    expect(ingest.deliver(delivery(payload, { signature: "sha256=bad" })).status).toBe(401);
    expect(ingest.deliver(delivery(payload, { raw: "{not json" })).status).toBe(400);

    const noSecret = setup({ secret: null });
    expect(noSecret.ingest.deliver(delivery(payload)).status).toBe(503);
  });

  test("forward frames skip HMAC verification (WebSocket is authenticated by token)", () => {
    const { ingest, queued } = setup({ secret: null });
    const result = ingest.forHook(42)(delivery(payload, { signature: null }));
    expect(result.status).toBe(202);
    expect(queued).toHaveLength(1);
  });

  test("deduplicates by delivery id", () => {
    const { ingest, queued } = setup();
    expect(ingest.deliver(delivery(payload, { deliveryId: "d-1" })).status).toBe(202);
    const duplicate = ingest.deliver(delivery(payload, { deliveryId: "d-1" }));
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.outcome).toBe("duplicate");
    expect(queued).toHaveLength(1);
  });

  test("ignores events outside repo/event/action filters", () => {
    const { ingest, queued } = setup({
      rules: {
        [REPO]: {
          workflow_run: ["completed"],
          issues: [],
        },
      },
    });
    expect(ingest.deliver(delivery(payload, { event: "issues", deliveryId: "d-1" })).status).toBe(202);
    expect(ingest.deliver(delivery(payload, { event: "issues", deliveryId: "d-2" })).body.outcome).toBe("accepted");
    expect(ingest.deliver(delivery({ ...payload, action: "requested" }, { deliveryId: "d-3" })).body).toMatchObject({
      outcome: "ignored",
      reason: "action-not-in-filter:requested",
    });
    expect(
      ingest.deliver(delivery({ ...payload, repository: { full_name: "other/repo" } }, { deliveryId: "d-4" })).body,
    ).toMatchObject({ outcome: "ignored", reason: "repo-not-allowed:other/repo" });
    expect(ingest.deliver(delivery({ ...payload, repository: {} }, { deliveryId: "d-5" })).body).toMatchObject({
      outcome: "ignored",
      reason: "no-repository",
    });
    expect(queued).toHaveLength(2);
  });

  test("reports dropped when the queue is full", () => {
    const { ingest, setFull } = setup();
    setFull(true);
    const result = ingest.deliver(delivery(payload));
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ outcome: "dropped", reason: "queue-full" });
  });

  test("HTTP hook id allowlist rejects unknown hooks; forward bypasses it", () => {
    const { ingest } = setup({ allowlist: ["10"] });
    expect(ingest.deliver(delivery(payload, { hookId: "99", deliveryId: "d-1" })).status).toBe(401);
    expect(ingest.forHook(42)(delivery(payload, { hookId: "42", deliveryId: "d-2", signature: null })).status).toBe(202);
  });
});
