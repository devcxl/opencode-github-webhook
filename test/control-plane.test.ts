import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/core/config.ts";
import { createLogger } from "../src/core/log.ts";
import { openDatabase } from "../src/core/store/db.ts";
import type { ForwardChannel } from "../src/host/forward-channel.ts";
import { registerGuard, resetGuardRegistry } from "../src/host/guard-registry.ts";
import { resetProcessState } from "../src/host/process-state.ts";
import { createReceiver } from "../src/host/receiver.ts";
import { registerControlPlane } from "../src/host/rpc.ts";
import { tempDbPath } from "./helpers.ts";

/**
 * The control plane is how an operator sees the plugin (design §10): queue, budget, guardrails and
 * whether an ingress is listening. These tests read it through the registration the plugin makes.
 */

const logger = createLogger({ level: "error", write: () => {} });

/** A channel that never starts: the status of a plugin whose forward channel is switched off. */
function idleChannel(): ForwardChannel {
  return { start: () => {}, stop: async () => {}, status: () => [] };
}

async function controlPlane(config: ReturnType<typeof validateConfig>, channel: ForwardChannel = idleChannel()) {
  const db = openDatabase(tempDbPath());
  const receiver = createReceiver({
    config,
    db,
    logger,
    secret: "test-secret",
    now: () => 1_700_000_000_000,
  });
  let captured: Record<string, (input?: unknown) => Promise<unknown>> = {};
  const ctx = {
    rpc: {
      async register(_definition: unknown, handlers: Record<string, (input?: unknown) => Promise<unknown>>) {
        captured = handlers;
        return { dispose: async () => {} };
      },
    },
  };
  const control = await registerControlPlane({
    ctx,
    db,
    logger,
    receiver,
    loop: { paused: false } as never,
    config,
    configPath: "/tmp/ghw-config.json",
    dbPath: "/tmp/ghw.db",
    channel,
  });
  const status = async () => (await captured.status!({})) as Record<string, any>;
  return { db, receiver, control, status };
}

describe("control plane status", () => {
  test("reports the ingress honestly when the listener is switched off", async () => {
    resetProcessState();
    const config = validateConfig({
      listen: { secret: "test-secret", port: 0, enabled: false },
      repos: { "devcxl/xxxxxxxx": {} },
    });
    const { db, receiver, control, status } = await controlPlane(config);

    const output = await status();

    expect(output.plugin).toMatchObject({ id: "github-webhook", listening: false, port: null, paused: false });
    expect(receiver.listening).toBe(false);
    await control!.dispose();
    db.close();
  });

  test("reports the forward channel per repository", async () => {
    resetProcessState();
    const config = validateConfig({ listen: { secret: "test-secret", port: 0 }, repos: { "devcxl/xxxxxxxx": {} } });
    const channel: ForwardChannel = {
      start: () => {},
      stop: async () => {},
      status: () => [
        {
          repo: "devcxl/xxxxxxxx",
          hookId: 42,
          state: "connected",
          received: 3,
          lastEvent: "issues",
          lastEventAt: 1_700_000_000_000,
          lastError: null,
          staleDeleted: 1,
        },
      ],
    };
    const { db, control, status } = await controlPlane(config, channel);

    const output = await status();

    expect(output.channel).toEqual([
      {
        repo: "devcxl/xxxxxxxx",
        hookId: 42,
        state: "connected",
        received: 3,
        lastEvent: "issues",
        lastEventAt: 1_700_000_000_000,
        lastError: null,
        staleDeleted: 1,
      },
    ]);
    await control!.dispose();
    db.close();
  });

  test("reports the guardrail aggregate for the whole process", async () => {
    resetProcessState();
    const config = validateConfig({ listen: { secret: "test-secret", port: 0 }, repos: { "devcxl/xxxxxxxx": {} } });
    const { db, control, status } = await controlPlane(config);
    registerGuard("/tmp/opencode/t10/locA", {
      register: async () => {},
      dispose: async () => {},
      handlePermissionAsked: () => {},
      stats: () => ({
        kept: { "gh-review": ["glob", "grep", "read"] },
        pruned: { "gh-review": ["shell"] },
        blocked: 2,
        blockedReasons: { "secret-path": 2 },
        rejectedAsks: 1,
        hardened: [],
        missingAgents: [],
      }),
    });

    const output = await status();

    expect(output.guard).toMatchObject({ blocked: 2, rejectedAsks: 1, kept: { "gh-review": ["glob", "grep", "read"] } });
    expect(output.guard.locations).toEqual(["/tmp/opencode/t10/locA"]);
    resetGuardRegistry();
    await control!.dispose();
    db.close();
  });
});
