import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardLocations, resetGuardRegistry } from "../src/host/guard-registry.ts";
import plugin from "../src/host/plugin.ts";
import { processState, resetProcessState } from "../src/host/process-state.ts";
import { tempDir } from "./helpers.ts";

/**
 * The plugin assembly (plugin.ts): one daemon per process, one guard per location.
 *
 * opencode loads the plugin once per location and each load runs setup in a fresh module registry,
 * so this is the seam where "did the daemon get built zero, one or three times" is decided — the
 * bug this shape exists to prevent (process-state.ts). Everything network-facing is switched off
 * in the config (listen, forward, reconcile), so the test exercises the real setup without a port,
 * a webhook or a GitHub call.
 */

const ENV_KEY = "GHW_GITHUB_TOKEN";

function writeConfig(dir: string): string {
  const configPath = join(dir, "ghw-config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      listen: { enabled: false, secret: "test-secret" },
      store: { dbPath: join(dir, "ghw.db") },
      forward: { enabled: false },
      reconcile: { enabled: false },
      repos: { "devcxl/xxxxxxxx": {} },
      logLevel: "error",
    }),
  );
  return configPath;
}

function fakeCtx(directory: string, configPath: string) {
  const state = { rpcRegistrations: 0 };
  const disposable = async () => ({ dispose: async () => {} });
  const ctx = {
    options: { configPath },
    location: { directory },
    // The real subscription is a long-lived async iterable; ending it immediately is enough here,
    // because nothing in assembly depends on receiving an event.
    event: { subscribe: async function* () {} },
    session: {
      create: async () => ({ id: "ses_plugin_test" }),
      prompt: async () => ({}),
      wait: async () => ({}),
      interrupt: async () => ({}),
      get: async () => ({ cost: 0, tokens: { input: 0, output: 0 } }),
      hook: disposable,
    },
    plugin: { list: async () => ({ data: [] }) },
    agent: { transform: disposable },
    tool: { hook: disposable },
    permission: { hook: disposable, reply: async () => ({}) },
    rpc: {
      register: async () => {
        state.rpcRegistrations += 1;
        return { dispose: async () => {} };
      },
    },
  };
  return { ctx, state };
}

const setup = (plugin as unknown as { setup: (context: unknown) => Promise<() => Promise<void>> }).setup.bind(plugin);

describe("plugin assembly", () => {
  let previousToken: string | undefined;

  beforeEach(() => {
    previousToken = process.env[ENV_KEY];
    process.env[ENV_KEY] = "ghp_test_token";
    resetProcessState();
    resetGuardRegistry();
  });

  afterEach(() => {
    if (previousToken === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = previousToken;
    resetProcessState();
    resetGuardRegistry();
  });

  test("one daemon per process, one guard per location, one clean teardown", async () => {
    const dir = tempDir("ghw-plugin-");
    const configPath = writeConfig(dir);
    const locA = join(dir, "locA");
    const locB = join(dir, "locB");

    const a = fakeCtx(locA, configPath);
    const disposeA = await setup(a.ctx);
    const daemon = processState().daemon;
    expect(daemon).toBeDefined();
    expect(daemon?.owner).toBe(locA);
    expect(guardLocations()).toEqual([locA]);
    expect(a.state.rpcRegistrations).toBe(1);

    // A second location registers its own guard only; the daemon is not rebuilt, and the control
    // plane stays registered exactly once.
    const b = fakeCtx(locB, configPath);
    const disposeB = await setup(b.ctx);
    expect(processState().daemon).toBe(daemon);
    expect(guardLocations().sort()).toEqual([locA, locB].sort());
    expect(b.state.rpcRegistrations).toBe(0);

    await disposeB();
    expect(guardLocations()).toEqual([locA]);
    expect(processState().daemon).toBe(daemon);

    await disposeA();
    expect(processState().daemon).toBeUndefined();
    expect(guardLocations()).toEqual([]);
  });
});
