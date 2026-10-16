import { describe, expect, test } from "bun:test";
import { createLogger } from "../src/core/log.ts";
import { createTextCollector } from "../src/core/session/text-collector.ts";
import { createSessionRuntime, type PluginSessionContext } from "../src/host/session-runtime.ts";

const logger = createLogger({ level: "error", write: () => {} });

function fakeContext(activePlugins: { id: string; state: { status: string } }[] = []) {
  return {
    session: {
      async create() {
        return { id: "ses_1" };
      },
      async prompt() {},
      async wait() {},
      async interrupt() {},
      async get() {
        return { cost: 0.5, tokens: { input: 10, output: 20 } };
      },
    },
    plugin: {
      async list() {
        return { data: activePlugins };
      },
    },
  } satisfies PluginSessionContext;
}

describe("session runtime", () => {
  test("waits for an assistant answer instead of reading once (events lag behind idle)", async () => {
    const collector = createTextCollector();
    const runtime = createSessionRuntime({ ctx: fakeContext(), collector, logger });

    // The durable text event shows up 300ms after the session already reported itself idle.
    setTimeout(() => {
      collector.handle({
        type: "session.text.ended",
        data: { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 1, text: '```json\n{"ok":true}\n```' },
      });
    }, 300);

    const text = await runtime.waitForAssistantText("ses_1", { since: null, graceMs: 2000, pollMs: 25 });
    expect(text).toContain('{"ok":true}');
  });

  test("times out when no answer arrives, and skips an answer that is not newer", async () => {
    const collector = createTextCollector();
    const runtime = createSessionRuntime({ ctx: fakeContext(), collector, logger });
    collector.handle({
      type: "session.text.ended",
      data: { sessionID: "ses_1", assistantMessageID: "msg_a", ordinal: 1, text: "first" },
    });

    expect(runtime.lastAssistantMessageId("ses_1")).toBe("msg_a");
    const stale = await runtime.waitForAssistantText("ses_1", { since: "msg_a", graceMs: 150, pollMs: 25 });
    expect(stale).toBeNull();

    collector.handle({
      type: "session.text.ended",
      data: { sessionID: "ses_1", assistantMessageID: "msg_b", ordinal: 2, text: "second" },
    });
    const fresh = await runtime.waitForAssistantText("ses_1", { since: "msg_a", graceMs: 150, pollMs: 25 });
    expect(fresh).toBe("second");
    runtime.forget("ses_1");
    expect(runtime.lastAssistantMessageId("ses_1")).toBeNull();
  });

  test("the activation gate reports whether this plugin is active for a location", async () => {
    const collector = createTextCollector();
    const idle = createSessionRuntime({ ctx: fakeContext(), collector, logger });
    expect(await idle.ensureLocationActive("/tmp/x", { timeoutMs: 120, pollMs: 40 })).toBe(false);

    const active = createSessionRuntime({
      ctx: fakeContext([{ id: "github-webhook", state: { status: "active" } }]),
      collector,
      logger,
    });
    expect(await active.ensureLocationActive("/tmp/x", { timeoutMs: 120, pollMs: 40 })).toBe(true);
  });

  test("reads cost and tokens from the session info", async () => {
    const runtime = createSessionRuntime({ ctx: fakeContext(), collector: createTextCollector(), logger });
    expect(await runtime.cost("ses_1")).toEqual({ usd: 0.5, tokens: 30 });
  });
});

describe("text collector", () => {
  test("keeps the newest answer per session and stays bounded", () => {
    const collector = createTextCollector({ maxSessions: 2 });
    const event = (sessionID: string, assistantMessageID: string, ordinal: number, text: string) => ({
      type: "session.text.ended",
      data: { sessionID, assistantMessageID, ordinal, text },
    });

    collector.handle(event("a", "m1", 1, "one"));
    collector.handle(event("a", "m2", 2, "two"));
    collector.handle(event("a", "m1", 1, "stale")); // out-of-order delivery must not win
    expect(collector.latest("a")).toMatchObject({ assistantMessageID: "m2", text: "two" });

    collector.handle(event("b", "m1", 1, "b"));
    collector.handle(event("c", "m1", 1, "c"));
    expect(collector.size).toBe(2);
    expect(collector.latest("a")).toBeNull(); // trimmed as the least recently active session
  });

  test("ignores unrelated events and malformed payloads", () => {
    const collector = createTextCollector();
    collector.handle({ type: "session.tool.called", data: { sessionID: "a" } });
    collector.handle({ type: "session.text.ended", data: { sessionID: "a" } });
    collector.handle({ type: "session.text.ended", data: { sessionID: "a", assistantMessageID: "m", text: 42 } });
    expect(collector.latest("a")).toMatchObject({ assistantMessageID: "m", text: "" });
    expect(collector.size).toBe(1);
  });
});
