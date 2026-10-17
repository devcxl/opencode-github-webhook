import type { LogFileSink } from "../core/log-file.ts";
import type { BotSessionRuntime } from "../core/session/runtime.ts";
import type { Guard } from "./guard.ts";

/**
 * 必须**每进程**存在一份、由每个插件实例共享的状态。
 *
 * opencode 按 location 加载插件实例，而每个实例有自己的模块注册表：模块级变量是按实例的，不是
 * 按进程的。挂在模块变量上的 daemon 因此起来了三次（三个 worker 循环抢一条队列，三个监听器抢
 * 一个端口）—— 实测见过。`globalThis` 是这个进程里所有实例唯一能达成一致的地方。
 */
export interface ProcessState {
  /** 第一个加载插件的 location 搭起的 daemon。 */
  daemon?: {
    runtime: BotSessionRuntime;
    stop: () => Promise<void>;
    /** 搭起它的 location 目录：只有那个 location 会拆它。 */
    owner: string;
  };
  /** guard hook 是按 location 的，所以每个目录一个 guard（design §8.2）。 */
  guards: Map<string, Guard>;
  /**
   * 每进程一个日志文件 sink：多个 location 如果各写一份，会各自持有 fd 与字节计数，
   * 轮转时互相踩（旧 fd 继续写已改名的文件）。由第一个 location 创建，其余复用。
   */
  logSink?: LogFileSink;
}

/** `Symbol.for` 走全局注册表：各插件实例的模块注册表不同，普通模块变量对不上号。 */
const KEY = Symbol.for("opencode-github-webhook.process-state");

/** 取本进程的共享状态，首次访问时惰性创建。 */
export function processState(): ProcessState {
  const holder = globalThis as unknown as Record<symbol, ProcessState | undefined>;
  let state = holder[KEY];
  if (!state) {
    state = { guards: new Map() };
    holder[KEY] = state;
  }
  return state;
}

/** 测试接缝：忘掉 daemon 与所有已登记的 guard。 */
export function resetProcessState(): void {
  const holder = globalThis as unknown as Record<symbol, ProcessState | undefined>;
  delete holder[KEY];
}
