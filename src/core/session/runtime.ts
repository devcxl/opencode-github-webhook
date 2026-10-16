export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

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
  permissions?: PermissionRule[];
  model?: ModelRef;
}

export interface WaitOptions {
  timeoutMs: number;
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
  /** Last assistant text captured from the event stream. */
  assistantText(sessionID: string): string | null;
  cost(sessionID: string): Promise<{ usd: number; tokens: number } | null>;
  forget(sessionID: string): void;
}
