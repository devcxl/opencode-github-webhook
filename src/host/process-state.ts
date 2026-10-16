import type { BotSessionRuntime } from "../core/session/runtime.ts";
import type { Guard } from "./guard.ts";

/**
 * State that must exist once per **process**, shared by every plugin instance.
 *
 * opencode loads a plugin instance per location, and each instance gets its own module registry:
 * module-level variables are per instance, not per process. A daemon anchored in a module variable
 * therefore came up three times (three worker loops on one queue, three listeners fighting for one
 * port) — observed live. `globalThis` is the one place every instance of this process agrees on.
 */
export interface ProcessState {
  /** The daemon built by the first location that loaded the plugin. */
  daemon?: {
    runtime: BotSessionRuntime;
    stop: () => Promise<void>;
    /** Directory of the location that built it: only that location tears it down. */
    owner: string;
  };
  /** Guard hooks are per location, so there is one guard per directory (design §8.2). */
  guards: Map<string, Guard>;
}

const KEY = Symbol.for("opencode-github-webhook.process-state");

export function processState(): ProcessState {
  const holder = globalThis as unknown as Record<symbol, ProcessState | undefined>;
  let state = holder[KEY];
  if (!state) {
    state = { guards: new Map() };
    holder[KEY] = state;
  }
  return state;
}

/** Test seam: forget the daemon and every registered guard. */
export function resetProcessState(): void {
  const holder = globalThis as unknown as Record<symbol, ProcessState | undefined>;
  delete holder[KEY];
}
