import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardLocations, resetGuardRegistry } from "../src/host/guard-registry.ts";
import plugin from "../src/host/plugin.ts";
import { processState, resetProcessState } from "../src/host/process-state.ts";
import { tempDir } from "./helpers.ts";

/**
 * 插件装配（plugin.ts）：每个进程一个 daemon，每个 location 一个 guard。
 *
 * opencode 对每个 location 加载一次插件，而每次加载都在全新的 module registry 里跑 setup，所以这里
 * 正是"daemon 到底建了零次、一次还是三次"的分界点——这个形状就是为了防住那个 bug（process-state.ts）。
 * 配置里所有联网入口都已关掉（listen、forward、reconcile），因此测试跑的是真实装配，却不需要端口、
 * webhook 或 GitHub 调用。
 */

const ENV_KEY = "GHW_GITHUB_TOKEN";

function writeConfig(dir: string, overrides: Record<string, unknown> = {}): string {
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
      ...overrides,
    }),
  );
  return configPath;
}

/** 默认日志路径由 XDG_STATE_HOME 决定；测试统一指到临时目录，避免碰真实状态目录。 */
function defaultLogFile(): string {
  return join(process.env.XDG_STATE_HOME ?? "", "opencode-github-webhook", "ghw.log");
}

function fakeCtx(directory: string, configPath: string) {
  const state = { rpcRegistrations: 0 };
  const disposable = async () => ({ dispose: async () => {} });
  const ctx = {
    options: { configPath },
    location: { directory },
    // 真实订阅是一个长期存活的 async iterable；这里立即结束就够了，
    // 因为装配过程中没有任何环节依赖收到事件。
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
  let previousStateHome: string | undefined;

  beforeEach(() => {
    previousToken = process.env[ENV_KEY];
    process.env[ENV_KEY] = "ghp_test_token";
    previousStateHome = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = tempDir("ghw-xdg-");
    resetProcessState();
    resetGuardRegistry();
  });

  afterEach(() => {
    if (previousToken === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = previousToken;
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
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

    // 第二个 location 只注册自己的 guard；daemon 不会重建，control plane 也仍然只注册一次。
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

  test("writes the same log lines to the default file under the state dir", async () => {
    const dir = tempDir("ghw-plugin-");
    const configPath = writeConfig(dir, { logLevel: "info" });
    const dispose = await setup(fakeCtx(join(dir, "loc"), configPath).ctx);

    const logFile = defaultLogFile();
    expect(existsSync(logFile)).toBe(true);
    const started = readFileSync(logFile, "utf8");
    expect(started.trim().split("\n").length).toBeGreaterThan(0);
    expect(started).toContain("github-webhook ready");
    // 文件里是脱敏后的最终 JSON 行，与 stdout 同源。
    const firstLine = JSON.parse(started.trim().split("\n")[0] ?? "{}") as { ts?: string; level?: string };
    expect(firstLine.level).toBe("info");
    expect(typeof firstLine.ts).toBe("string");

    await dispose();
    expect(readFileSync(logFile, "utf8")).toContain("github-webhook stopped");
  });

  test("logFile off disables the file and keeps stdout only", async () => {
    const dir = tempDir("ghw-plugin-");
    const configPath = writeConfig(dir, { logLevel: "info", logFile: "off" });
    const dispose = await setup(fakeCtx(join(dir, "loc"), configPath).ctx);
    await dispose();
    expect(existsSync(defaultLogFile())).toBe(false);
  });
});
