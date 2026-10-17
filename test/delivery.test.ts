import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/core/config.ts";
import { createLogger } from "../src/core/log.ts";
import { computeSignature } from "../src/core/signature.ts";
import { openDatabase } from "../src/core/store/db.ts";
import { countQueued, listJobs } from "../src/core/store/jobs.ts";
import { createDeliveryHandler, type RawDelivery } from "../src/host/delivery.ts";
import { tempDbPath } from "./helpers.ts";

/**
 * 共用 delivery 接缝（ticket #23）：一个函数把校验过的原始 delivery 变成 job，不管它是怎么送来的。
 * HTTP receiver 在旁边用真实 socket 测；这里从完全不是 HTTP 的最高点进入——headers 加字节。
 */

const SECRET = "test-secret";
const REPO = "devcxl/xxxxxxxx";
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

function setup(overrides: Record<string, unknown> = {}) {
  const db = openDatabase(tempDbPath());
  const config = validateConfig({
    dryRun: false,
    listen: { secret: SECRET, port: 0 },
    repos: { [REPO]: {} },
    ...overrides,
  });
  const deliver = createDeliveryHandler({ config, db, logger, secret: SECRET });
  return { db, config, deliver };
}

/** `undefined` 表示取默认值，`null` 表示故意不带该 header（用于校验缺失时的行为）。 */
function delivery(
  options: {
    body?: string;
    event?: string | null;
    deliveryId?: string | null;
    signature?: string | null;
    hookId?: string | null;
  } = {},
): RawDelivery {
  const body = options.body ?? PAYLOAD;
  const headers = new Headers({ "content-type": "application/json" });
  const event = options.event === undefined ? "pull_request" : options.event;
  const deliveryId = options.deliveryId === undefined ? "delivery-1" : options.deliveryId;
  const signature =
    options.signature === undefined ? computeSignature(SECRET, new TextEncoder().encode(body)) : options.signature;
  if (event) headers.set("x-github-event", event);
  if (deliveryId) headers.set("x-github-delivery", deliveryId);
  if (signature) headers.set("x-hub-signature-256", signature);
  if (options.hookId) headers.set("x-github-hook-id", options.hookId);
  return { headers, raw: new TextEncoder().encode(body) };
}

describe("shared delivery handler", () => {
  test("a verified delivery becomes a job, with no HTTP server involved", () => {
    const { db, deliver } = setup();

    const result = deliver(delivery());

    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ outcome: "accepted", kind: "review" });
    const jobs = listJobs(db);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "review", repo: REPO, targetNumber: 7, headSha: "abc123" });
    db.close();
  });

  test("a bad signature is rejected and nothing is queued", () => {
    const { db, deliver } = setup();

    const result = deliver(delivery({ signature: "sha256=deadbeef" }));

    expect(result).toEqual({ status: 401, body: { error: "invalid signature" } });
    expect(countQueued(db)).toBe(0);
    db.close();
  });

  test("the two GitHub headers are required", () => {
    const { db, deliver } = setup();

    expect(deliver(delivery({ event: null })).status).toBe(400);
    expect(deliver(delivery({ deliveryId: null })).status).toBe(400);
    expect(countQueued(db)).toBe(0);
    db.close();
  });

  test("a body that is not JSON is rejected", () => {
    const { db, deliver } = setup();

    const result = deliver(delivery({ body: "not json at all" }));

    expect(result).toEqual({ status: 400, body: { error: "payload is not JSON" } });
    expect(countQueued(db)).toBe(0);
    db.close();
  });

  test("a replayed delivery is a duplicate, not a second job", () => {
    const { db, deliver } = setup();

    expect(deliver(delivery()).status).toBe(202);
    const replay = deliver(delivery());

    expect(replay).toEqual({ status: 200, body: { outcome: "duplicate" } });
    expect(listJobs(db)).toHaveLength(1);
    db.close();
  });

  test("an event we do not handle is recorded as ignored, not as a job", () => {
    const { db, deliver } = setup();

    const result = deliver(delivery({ event: "push" }));

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ outcome: "ignored" });
    expect(String(result.body.reason)).toContain("event-not-handled");
    expect(countQueued(db)).toBe(0);
    db.close();
  });

  test("a route rejection is traced at debug level with the reason", () => {
    const lines: { level: string; msg: string; [field: string]: unknown }[] = [];
    const db = openDatabase(tempDbPath());
    const config = validateConfig({ dryRun: false, listen: { secret: SECRET, port: 0 }, repos: { [REPO]: {} } });
    const deliver = createDeliveryHandler({
      config,
      db,
      logger: createLogger({ level: "debug", write: (line) => lines.push(JSON.parse(line)) }),
      secret: SECRET,
    });
    const draft = JSON.stringify({
      action: "opened",
      repository: { full_name: REPO },
      pull_request: { number: 9, draft: true, head: { sha: "draftsha", repo: { full_name: REPO } } },
      sender: { login: "devcxl", type: "User" },
    });

    const result = deliver(delivery({ body: draft }));

    expect(result.body).toMatchObject({ outcome: "ignored", reason: "draft" });
    const ignored = lines.find((line) => line.level === "debug" && line.msg === "投递：路由忽略");
    expect(ignored).toMatchObject({
      event: "pull_request",
      action: "opened",
      repo: REPO,
      targetNumber: 9,
      reason: "draft",
      dryRun: false,
    });
    db.close();
  });

  test("a delivery from a hook outside the allowlist is rejected", () => {
    const { db, deliver } = setup({ listen: { secret: SECRET, port: 0, hookIdAllowlist: ["999"] } });

    const result = deliver(delivery({ hookId: "123" }));

    expect(result).toEqual({ status: 401, body: { error: "hook id not allowed" } });
    expect(countQueued(db)).toBe(0);
    db.close();
  });

  test("a full queue drops the delivery instead of growing", () => {
    const { db, deliver } = setup({ limits: { queueMax: 1 } });

    expect(deliver(delivery()).status).toBe(202);
    const second = deliver(delivery({ deliveryId: "delivery-2" }));

    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ outcome: "dropped" });
    expect(listJobs(db)).toHaveLength(1);
    db.close();
  });
});
