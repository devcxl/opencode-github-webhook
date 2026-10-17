/**
 * 日志文件 sink：把已脱敏的整行 JSON 追加到文件，并负责创建（0600）、按大小轮转、
 * 失败降级与关闭。组合发生在装配层（design §10）：stdout 与文件拿到同一行，脱敏只做一次。
 */
import { chmodSync, closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { defaultLogPath } from "./state.ts";

/** 单文件上限 5 MiB；轮转文件保留 1 份（常量，不做配置键）。 */
export const LOG_FILE_MAX_BYTES = 5 * 1024 * 1024;
/** 轮转文件后缀；保留份数由这个固定后缀体现（只留 .1）。 */
const ROTATED_SUFFIX = ".1";

/** 文件 sink 的最小面：写一整行、关闭。写失败后 sink 自行停用，调用方无需处理错误。 */
export interface LogFileSink {
  write(line: string): void;
  close(): void;
}

export interface LogFileSinkOptions {
  path: string;
  /** 测试接缝：缩小阈值，便于用小文件验证轮转。 */
  maxBytes?: number;
  /** 降级提示的输出面；默认 stdout，且每个 sink 最多提示一次。 */
  notice?: (line: string) => void;
}

/**
 * 解析 `logFile` 配置：缺省 = 状态目录下的 ghw.log；`"off"` = 关闭；其他值即自定义路径。
 * XDG 环境变量可注入，便于测试隔离。
 */
export function resolveLogPath(logFile: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (logFile === "off") return undefined;
  return logFile ?? defaultLogPath(env);
}

function defaultNotice(line: string): void {
  process.stdout.write(line + "\n");
}

/** 创建 sink；打开与写入全部失败降级，绝不向调用方抛出。 */
export function createLogFileSink(options: LogFileSinkOptions): LogFileSink {
  const maxBytes = options.maxBytes ?? LOG_FILE_MAX_BYTES;
  const notice = options.notice ?? defaultNotice;
  let fd: number | undefined;
  let size = 0;
  let disabled = false;
  let closed = false;

  const open = (): void => {
    mkdirSync(dirname(options.path), { recursive: true });
    fd = openSync(options.path, "a", 0o600);
    // 既有文件可能是旧版本或人工创建的，打开时统一收紧到 0600。
    chmodSync(options.path, 0o600);
    size = statSync(options.path).size;
  };

  const disable = (error: unknown): void => {
    if (disabled) return;
    disabled = true;
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 已经坏了，关闭失败也无需再处理。
      }
      fd = undefined;
    }
    try {
      notice(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "warn",
          msg: "日志文件写入已停用，仅保留 stdout",
          path: options.path,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } catch {
      // 提示本身失败时保持静默：日志不能拖垮主流程。
    }
  };

  const rotate = (): void => {
    if (fd !== undefined) {
      closeSync(fd);
      fd = undefined;
    }
    const rotated = `${options.path}${ROTATED_SUFFIX}`;
    rmSync(rotated, { force: true });
    renameSync(options.path, rotated);
    open();
  };

  return {
    write(line) {
      if (disabled || closed) return;
      const bytes = Buffer.byteLength(line) + 1;
      try {
        if (fd === undefined) open();
        if (size > 0 && size + bytes > maxBytes) rotate();
        if (fd === undefined) return;
        writeSync(fd, line + "\n");
        size += bytes;
      } catch (error) {
        disable(error);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      if (fd === undefined) return;
      try {
        closeSync(fd);
      } catch {
        // 关闭失败不影响进程退出。
      }
      fd = undefined;
    },
  };
}
