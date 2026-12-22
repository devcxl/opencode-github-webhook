import { readFileSync } from "node:fs";
import { z } from "zod";
import { defaultConfigPath } from "./state.ts";

/**
 * 配置的载入与校验：schema 即唯一事实来源，负责默认值、闭集约束与未知顶层键报错（fail-fast）。
 * 支持整串 `${ENV}` 引用；配置可以直接写在 opencode.json 的 plugin options 里，也可以用 configPath 指向文件。
 */

export class ConfigError extends Error {}

const modelRefSchema = z.union([
  z.string().min(1),
  z.object({
    providerID: z.string().min(1),
    id: z.string().min(1),
    variant: z.string().optional(),
  }),
]);

/** 事件 → 允许的 action 列表；空数组表示该事件的所有 action 都接收。 */
const eventActionsSchema = z
  .record(z.string().min(1), z.array(z.string().min(1)))
  .refine((value) => Object.keys(value).length > 0, "must contain at least one event");

const repoNameSchema = z.string().regex(/^[^/]+\/[^/]+$/, "must be owner/name");

const schema = z.object({
  github: z
    .object({
      apiBase: z.string().min(1).default("https://api.github.com"),
      tokenEnv: z.string().min(1).default("GHW_GITHUB_TOKEN"),
    })
    .prefault({}),
  listen: z
    .object({
      /** 默认关闭：只走转发通道时不需要端口，也不需要 webhook secret。 */
      enabled: z.boolean().default(false),
      host: z.string().min(1).default("127.0.0.1"),
      port: z.number().int().min(0).max(65535).default(8080),
      path: z.string().min(1).default("/webhook"),
      secretEnv: z.string().min(1).default("GHW_WEBHOOK_SECRET"),
      secret: z.string().min(1).optional(),
      hookIdAllowlist: z.array(z.string()).default([]),
      rebindBaseMs: z.number().int().positive().default(1500),
      rebindMaxMs: z.number().int().positive().default(60_000),
    })
    .prefault({}),
  forward: z
    .object({
      /** 插件自建 dev webhook 并持有事件流（ADR 0004）；需要 GitHub token。 */
      enabled: z.boolean().default(true),
    })
    .prefault({}),
  /** 没有显式配置 repos 时，从当前 location 的 git remote 自动探测 GitHub 仓库。 */
  autoDetectRepo: z.boolean().default(true),
  /** 自动探测到的仓库使用的事件过滤；显式配置 repos 时忽略。 */
  events: eventActionsSchema.default({ workflow_run: ["completed"] }),
  /** 显式仓库规则：仓库 → 事件 → 允许的 action 列表。 */
  repos: z.record(repoNameSchema, eventActionsSchema).optional(),
  session: z
    .object({
      /** 固定目标 session；不配时自动创建并记录 id，重启后复用。 */
      id: z.string().min(1).optional(),
      agent: z.string().min(1).default("build"),
      /** 自动建会话用的模型：`"providerID/id"` 或 `{providerID,id,variant?}`；不配用默认模型。 */
      model: modelRefSchema.optional(),
      /** 自动建会话的 location；不配用插件当前 location。 */
      directory: z.string().min(1).optional(),
      title: z.string().min(1).default("GitHub 通知"),
    })
    .prefault({}),
  /** 内存队列上限；满了新事件直接返回 dropped。 */
  queueMax: z.number().int().positive().default(200),
  /** 日志落盘路径：缺省 = 状态目录下 ghw.log，`"off"` 关闭。 */
  logFile: z.string().min(1).optional(),
  logLevel: z.enum(["info", "warn", "error"]).default("info"),
});

/** 校验并填过默认值的完整配置；使用方拿到的每个字段都已是最终值。 */
export type Config = z.infer<typeof schema>;

/** 解析后的仓库规则：仓库 → 事件 → 允许的 action 列表。 */
export type RepoRules = Record<string, Record<string, string[]>>;

const KNOWN_TOP_LEVEL_KEYS = new Set(Object.keys(schema.shape));

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
    .join("; ");
}

/** 顶层未知键几乎都是拼写错误，宁可大声失败也不要静默忽略。 */
function assertKnownKeys(raw: Record<string, unknown>): void {
  const unknown = Object.keys(raw).filter((key) => !KNOWN_TOP_LEVEL_KEYS.has(key));
  if (unknown.length > 0) {
    throw new ConfigError(`unknown config key(s): ${unknown.join(", ")}`);
  }
}

/** 整串环境变量引用：`${NAME}`。 */
const ENV_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
/** 转义：`$${NAME}` 表示字面量 `${NAME}`。 */
const ESCAPED_ENV_REFERENCE = /^\$\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** 这些键的值是环境变量的名字，不是它指向的值，所以不插值。 */
const ENV_NAME_KEYS = new Set(["tokenEnv", "secretEnv"]);

function interpolateString(value: string, path: string, env: NodeJS.ProcessEnv): string {
  const escaped = ESCAPED_ENV_REFERENCE.exec(value);
  if (escaped) return `$\{${escaped[1]}}`;

  const reference = ENV_REFERENCE.exec(value);
  if (!reference) return value;

  const name = reference[1]!;
  const found = env[name];
  if (found === undefined || found.length === 0) {
    throw new ConfigError(`${path}: environment variable ${name} is not set`);
  }
  return found;
}

function interpolateEnv(value: unknown, path: string, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === "string") return interpolateString(value, path, env);
  if (Array.isArray(value)) return value.map((item, index) => interpolateEnv(item, `${path}[${index}]`, env));
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = ENV_NAME_KEYS.has(key) ? item : interpolateEnv(item, path ? `${path}.${key}` : key, env);
    }
    return result;
  }
  return value;
}

/** 校验任意已解析的 JSON 值：先展开环境变量引用，再按 schema 校验。 */
export function validateConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("config must be a JSON object");
  }
  assertKnownKeys(raw as Record<string, unknown>);
  const expanded = interpolateEnv(raw, "", env);
  const parsed = schema.safeParse(expanded);
  if (!parsed.success) throw new ConfigError(`invalid config: ${formatIssues(parsed.error)}`);
  return parsed.data;
}

/** 读取并校验配置文件；path 默认取 defaultConfigPath()。 */
export function loadConfigFile(path: string = defaultConfigPath(), env: NodeJS.ProcessEnv = process.env): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(`cannot read config file ${path}: ${(error as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`config file ${path} is not valid JSON: ${(error as Error).message}`);
  }
  return validateConfig(raw, env);
}

/** Fail-fast：开启 HTTP 入口时没有 webhook secret 就无法验签。 */
export function resolveSecret(config: Config, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = config.listen.secret ?? env[config.listen.secretEnv];
  return secret && secret.length > 0 ? secret : undefined;
}

/** 转发通道需要 token；未配置时返回 undefined，由装配层按 forward.enabled 决定是否报错。 */
export function resolveToken(config: Config, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = env[config.github.tokenEnv];
  return token && token.length > 0 ? token : undefined;
}
