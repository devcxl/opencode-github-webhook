import { homedir } from "node:os";
import { join } from "node:path";

/**
 * XDG 路径解析：状态目录与配置目录的唯一出处；env 可注入，便于测试隔离。
 */

const APP_DIR = "opencode-github-webhook";

function xdgDir(env: NodeJS.ProcessEnv, variable: string, fallbackSegments: string[]): string {
  const value = env[variable];
  const base = value && value.length > 0 ? value : join(homedir(), ...fallbackSegments);
  return join(base, APP_DIR);
}

/** 持久状态目录（队列数据库、worktree）。Design §4。 */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return xdgDir(env, "XDG_STATE_HOME", [".local", "state"]);
}

/** 队列数据库 ghw.db 的路径。 */
export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), "ghw.db");
}

/** 结构化日志的默认落盘路径：与 ghw.db 同目录（design §10）。 */
export function defaultLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), "ghw.log");
}

/** 隔离 worktree 的父目录，结构为 <owner>__<repo>/<jobId>。 */
export function worktreesDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), "worktrees");
}

/** 纯文本会话（triage）跑在按仓库稳定复用的 scratch 目录里：不需要仓库代码。 */
export function scratchDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), "scratch");
}

/** 配置文件的默认路径（XDG_CONFIG_HOME 下）。 */
export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(xdgDir(env, "XDG_CONFIG_HOME", [".config"]), "config.json");
}
