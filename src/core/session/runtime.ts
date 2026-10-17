/**
 * 作业对 opencode 的全部需求，以接口表达、不带任何插件 API 类型：作业因此保持宿主无关（design §3），
 * 测试里也能用假实现驱动。
 */

/** 模型引用：providerID + id + 可选 variant。 */
export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/** 建会话参数：directory 即 location，决定了哪个目录的插件实例会生效。 */
export interface CreateSessionInput {
  title: string;
  agent: string;
  directory: string;
  metadata: Record<string, unknown>;
  model?: ModelRef;
}

/** 等待策略：timeoutMs 到点即返回 timeout，pollMs 是轮询间隔。 */
export interface WaitOptions {
  timeoutMs: number;
  pollMs?: number;
}

/** assistant 的回答以 durable 事件到达，可能晚于 idle 信号（design §5.2）。 */
export interface WaitForTextOptions {
  /** 只接受 message id 与该值不同的回答（null = 任何回答）。 */
  since?: string | null;
  graceMs?: number;
  pollMs?: number;
}

/**
 * 一个作业用到的全部会话能力。真实实现见 host/session-runtime.ts（薄封装插件 API），测试里用假实现。
 */
export interface BotSessionRuntime {
  createSession(input: CreateSessionInput): Promise<{ id: string }>;
  /**
   * 激活闸门：prompt 发出前，该 location 的插件实例必须已 active，否则首次模型请求会跑在护栏钩子之前
   * （docs/research §C15/C16）。
   */
  ensureLocationActive(directory: string, options?: Omit<WaitOptions, "timeoutMs"> & { timeoutMs?: number }): Promise<boolean>;
  prompt(sessionID: string, text: string): Promise<void>;
  wait(sessionID: string, options: WaitOptions): Promise<"idle" | "timeout">;
  interrupt(sessionID: string): Promise<void>;
  /** 目前捕获到的最新 assistant 回答的 message id，没有则为 null。 */
  lastAssistantMessageId(sessionID: string): string | null;
  /** 等一条比 `since` 更新的 assistant 回答；超时未到返回 null。 */
  waitForAssistantText(sessionID: string, options?: WaitForTextOptions): Promise<string | null>;
  cost(sessionID: string): Promise<{ usd: number; tokens: number } | null>;
  /**
   * 该会话是否由本插件（任意 job）创建。权限兜底靠它区分：卡住的 bot 会话会被自动 reject，
   * 而用户自己的会话绝不受影响。
   */
  ownsSession(sessionID: string): boolean;
  forget(sessionID: string): void;
}
