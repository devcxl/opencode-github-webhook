/**
 * 结构化日志：每条消息一行 JSON，按字段名做敏感值脱敏，默认只写 stdout（design §10）。
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** 值绝不能进日志的字段名（design §5.5 凭证纪律）。 */
const SENSITIVE_KEY = /(token|secret|password|authorization|privatekey)/i;

/** 结构化 logger：level 是输出下限，child 在其上合并固定字段。 */
export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(base: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** 测试里覆盖它来捕获日志行，而不是写 stdout。 */
  write?: (line: string) => void;
  base?: Record<string, unknown>;
}

/** Error 经 JSON.stringify 只会变成 {}，留下 name/message 才有诊断价值。 */
function redact(value: unknown): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message };
  return value;
}

function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = SENSITIVE_KEY.test(key) ? "<redacted>" : redact(value);
  }
  return out;
}

/** 创建 logger；base 字段会并入每一行输出（先于调用点的字段，可被覆盖）。 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? "info";
  const write = options.write ?? ((line: string) => process.stdout.write(line + "\n"));
  const base = options.base ?? {};

  const emit = (entryLevel: LogLevel, message: string, fields?: Record<string, unknown>) => {
    if (LEVEL_ORDER[entryLevel] < LEVEL_ORDER[level]) return;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level: entryLevel,
      msg: message,
      ...redactFields(base),
      ...(fields ? redactFields(fields) : {}),
    });
    write(line);
  };

  return {
    debug: (message, fields) => emit("debug", message, fields),
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
    child: (childBase) => createLogger({ level, write, base: { ...base, ...childBase } }),
  };
}
