export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface CreateSessionInput {
  title: string;
  agent: string;
  directory: string;
  metadata: Record<string, unknown>;
  model?: ModelRef;
}

export interface WaitOptions {
  timeoutMs: number;
  pollMs?: number;
}

/** Assistants answers arrive as durable events that can lag behind the idle signal (design §5.2). */
export interface WaitForTextOptions {
  /** Only accept an answer whose message id differs from this one (null = any answer). */
  since?: string | null;
  graceMs?: number;
  pollMs?: number;
}

/**
 * Everything a job needs from opencode, expressed without any plugin API types so that jobs stay
 * host agnostic (design §3) and can be exercised with fakes in tests.
 */
export interface BotSessionRuntime {
  createSession(input: CreateSessionInput): Promise<{ id: string }>;
  /**
   * Activation gate: the location's plugin instance must be active before a prompt is sent,
   * otherwise the first model request runs without the guard hooks (docs/research §C15/C16).
   */
  ensureLocationActive(directory: string, options?: Omit<WaitOptions, "timeoutMs"> & { timeoutMs?: number }): Promise<boolean>;
  prompt(sessionID: string, text: string): Promise<void>;
  wait(sessionID: string, options: WaitOptions): Promise<"idle" | "timeout">;
  interrupt(sessionID: string): Promise<void>;
  /** Message id of the newest assistant answer captured so far, or null. */
  lastAssistantMessageId(sessionID: string): string | null;
  /** Wait for an assistant answer newer than `since`; returns null when none arrives in time. */
  waitForAssistantText(sessionID: string, options?: WaitForTextOptions): Promise<string | null>;
  cost(sessionID: string): Promise<{ usd: number; tokens: number } | null>;
  /**
   * True when this session was created by this plugin (any job). The permission fallback uses it
   * so a stuck bot session can be auto-rejected without ever touching the user's own sessions.
   */
  ownsSession(sessionID: string): boolean;
  forget(sessionID: string): void;
}
