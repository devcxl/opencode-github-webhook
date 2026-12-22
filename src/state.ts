import { homedir } from "node:os";
import { join } from "node:path";

/** XDG 路径解析：状态目录与配置目录的唯一出处；env 可注入，便于测试隔离。 */

const APP_DIR = "opencode-github-webhook";

function xdgDir(env: NodeJS.ProcessEnv, variable: string, fallbackSegments: string[]): string {
  const value = env[variable];
  const base = value && value.length > 0 ? value : join(homedir(), ...fallbackSegments);
  return join(base, APP_DIR);
}

/** 状态目录（日志文件默认放这里）。 */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return xdgDir(env, "XDG_STATE_HOME", [".local", "state"]);
}

/** 结构化日志的默认落盘路径。 */
export function defaultLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), "ghw.log");
}

/** 自动创建的目标 session 记录（只存 sessionID，重启后复用）。 */
export function defaultSessionStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), "sessions.json");
}

/** 配置文件的默认路径（XDG_CONFIG_HOME 下）。 */
export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(xdgDir(env, "XDG_CONFIG_HOME", [".config"]), "config.json");
}
