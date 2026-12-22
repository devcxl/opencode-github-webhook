import type { LogFileSink } from "../log-file.ts";

/**
 * 每进程共享状态：opencode 按 location 加载插件实例，每个实例有独立的模块注册表，
 * 只有 `globalThis` 能让所有实例看到同一个 daemon 与日志文件 sink。
 */
export interface ProcessState {
  daemon?: {
    stop: () => Promise<void>;
    owner: string;
  };
  logSink?: LogFileSink;
}

const KEY = Symbol.for("opencode-github-webhook.process-state");

export function processState(): ProcessState {
  const holder = globalThis as unknown as Record<symbol, ProcessState | undefined>;
  let state = holder[KEY];
  if (!state) {
    state = {};
    holder[KEY] = state;
  }
  return state;
}

/** 测试接缝：忘掉 daemon 与日志 sink。 */
export function resetProcessState(): void {
  const holder = globalThis as unknown as Record<symbol, ProcessState | undefined>;
  delete holder[KEY];
}
