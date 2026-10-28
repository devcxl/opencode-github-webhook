import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/config.ts";
import { createLogger } from "../src/log.ts";
import { openDatabase } from "../src/store/db.ts";
import type { ForwardChannel } from "../src/host/forward-channel.ts";
import { registerGuard, resetGuardRegistry } from "../src/host/guard-registry.ts";
import { resetProcessState } from "../src/host/process-state.ts";
import { createReceiver } from "../src/host/receiver.ts";
import { registerControlPlane, registerDegradedControlPlane } from "../src/host/rpc.ts";
import { tempDbPath } from "./helpers.ts";

/**
 * control plane 是运维观察插件的方式（design §10）：queue、budget、guardrails，以及各 ingress 是否在
 * 监听。这些测试通过插件实际做的那次注册来读取它。
 */

const logger = createLogger({ level: "error", write: () => {} });

/** 一个永不启动的 channel：对应 forward channel 被关掉时插件呈现的状态。 */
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
  // 假的 rpc.register 把 control plane 注册的 handler 截获下来，测试里直接调用。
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
    // 空库时 ingress 为空数组，而不是缺字段：消费者不必区分"没有数据"和"字段不存在"。
    expect(output.ingress).toEqual([]);
    await control!.dispose();
    db.$client.close();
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
    db.$client.close();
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
        blocked: 2,
        blockedReasons: { "secret-path": 2 },
        rejectedAsks: 1,
        missingAgents: [],
      }),
    });

    const output = await status();

    expect(output.guard).toMatchObject({ blocked: 2, rejectedAsks: 1, blockedReasons: { "secret-path": 2 } });
    expect(output.guard.locations).toEqual(["/tmp/opencode/t10/locA"]);
    expect(output.storage).toEqual({ available: true, error: null });
    resetGuardRegistry();
    await control!.dispose();
    db.$client.close();
  });

  test("a degraded control plane reports why storage is unavailable", async () => {
    resetProcessState();
    const config = validateConfig({ listen: { secret: "test-secret", port: 0 }, repos: { "devcxl/xxxxxxxx": {} } });

    let captured: Record<string, (input?: unknown) => Promise<unknown>> = {};
    const ctx = {
      rpc: {
        async register(_definition: unknown, handlers: Record<string, (input?: unknown) => Promise<unknown>>) {
          captured = handlers;
          return { dispose: async () => {} };
        },
      },
    };
    const control = await registerDegradedControlPlane({
      ctx,
      logger,
      config,
      configPath: "/tmp/ghw-config.json",
      dbPath: "/tmp/ghw.db",
      error: "存储不可用（/tmp/ghw.db）：迁移失败",
    });

    const output = (await captured.status!({})) as Record<string, any>;
    expect(output.storage).toEqual({ available: false, error: "存储不可用（/tmp/ghw.db）：迁移失败" });
    // 其余字段是空的，但不能缺——消费者不该区分"没有数据"和"字段不存在"。
    expect(output.queue).toEqual({ queued: 0, byStatus: {} });
    expect(output.recent).toEqual([]);
    expect(output.guard.locations).toEqual([]);

    // 写操作没有意义：一律报错，而不是假装成功。
    await expect(captured.pause!({})).rejects.toThrow(/存储不可用/);
    await expect(captured.retry!({ jobId: "job-1" })).rejects.toThrow(/存储不可用/);

    await control!.dispose();
  });
});
