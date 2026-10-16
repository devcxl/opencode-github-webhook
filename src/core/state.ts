import { homedir } from "node:os";
import { join } from "node:path";

const APP_DIR = "opencode-github-webhook";

function xdgDir(env: NodeJS.ProcessEnv, variable: string, fallbackSegments: string[]): string {
  const value = env[variable];
  const base = value && value.length > 0 ? value : join(homedir(), ...fallbackSegments);
  return join(base, APP_DIR);
}

/** Durable state (queue database, worktrees). Design §4. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return xdgDir(env, "XDG_STATE_HOME", [".local", "state"]);
}

export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), "ghw.db");
}

export function worktreesDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), "worktrees");
}

/** Text-only sessions (triage) run in a throwaway directory: no repository code is needed. */
export function scratchDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), "scratch");
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(xdgDir(env, "XDG_CONFIG_HOME", [".config"]), "config.json");
}
