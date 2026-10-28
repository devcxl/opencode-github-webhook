import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultLogPath } from "../src/state.ts";
import { guardLocations, resetGuardRegistry } from "../src/host/guard-registry.ts";
import plugin from "../src/host/plugin.ts";
import { processState, resetProcessState } from "../src/host/process-state.ts";
import { tempDir } from "./helpers.ts";

/**
 * 插件装配（plugin.ts）：每个进程一个 daemon，每个 location 一个 guard。
 *
 * opencode 对每个 location 加载一次插件，而每次加载都在全新的 module registry 里跑 setup，所以这里
 * 正是"daemon 到底建了零次、一次还是三次"的分界点——这个形状就是为了防住那个 bug（process-state.ts）。
 * 配置里所有联网入口都已关掉（listen、forward），因此测试跑的是真实装配，却不需要端口、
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
      repos: { "devcxl/xxxxxxxx": {} },
      logLevel: "error",
      ...overrides,
    }),
  );
  return configPath;
}

/** 读日志文件为 JSON 行；sink 每次整行追加，不会留下半行。 */
function readLogLines(path: string): Array<{ ts?: string; level?: string; msg?: string }> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { ts?: string; level?: string; msg?: string });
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

  test("storage unavailable: the plugin still starts, keeps the guard, and says why", async () => {
    const dir = tempDir("ghw-plugin-");
    const configPath = writeConfig(dir);
    // 一个坏掉的库文件：不是 SQLite，迁移必然失败。
    writeFileSync(join(dir, "ghw.db"), "definitely not a sqlite database");
    const location = join(dir, "locA");

    const a = fakeCtx(location, configPath);
    const dispose = await setup(a.ctx);

    // 护栏是安全能力，存储坏了也不能没有。
    expect(guardLocations()).toEqual([location]);
    // 控制面仍然注册，好让操作者看得到"为什么坏了"。
    expect(a.state.rpcRegistrations).toBe(1);
    expect(processState().daemon).toBeDefined();

    await dispose();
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

    const logFile = defaultLogPath();
    expect(existsSync(logFile)).toBe(true);
    const started = readLogLines(logFile);
    expect(started.length).toBeGreaterThan(0);
    // 不绑定完整文案（#44 会把消息改成中文）：两版都保留产品词 github-webhook，断言它 + JSON 结构即可。
    const [first] = started;
    expect(typeof first?.ts).toBe("string");
    expect(first?.level).toBe("info");
    expect(started.some((line) => line.msg?.includes("github-webhook"))).toBe(true);

    await dispose();
    // stopped 用 dispose 前后差集，避免依赖具体措辞。
    const stopped = readLogLines(logFile).slice(started.length);
    expect(stopped.some((line) => line.msg?.includes("github-webhook"))).toBe(true);
    // 装配销毁时 sink 收口：processState 上不再持有引用。
    expect(processState().logSink).toBeUndefined();
  });

  test("logFile off disables the file and keeps stdout only", async () => {
    const dir = tempDir("ghw-plugin-");
    const configPath = writeConfig(dir, { logLevel: "info", logFile: "off" });
    const dispose = await setup(fakeCtx(join(dir, "loc"), configPath).ctx);
    await dispose();
    expect(existsSync(defaultLogPath())).toBe(false);
  });
});
