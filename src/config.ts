import { readFileSync } from "node:fs";
import { z } from "zod";
import { defaultConfigPath } from "./state.ts";

/**
 * 配置的载入与校验：schema 即唯一事实来源，负责默认值、闭集约束与未知顶层键报错（fail-fast）。
 * schema 同时导出为 `Config` 类型，业务代码不应另立一份配置形状。
 */

/** 配置无法读取、不是合法 JSON 或校验不通过时抛出；一律当作启动失败处理。 */
export class ConfigError extends Error {}

const labelDefinition = z.object({
  color: z.string().optional(),
  description: z.string().optional(),
});

const repoConfig = z.object({
  /** 复用已有的本地 clone，而不是完整 clone 到缓存目录。 */
  localPath: z.string().optional(),
  /** 抓取用的 git remote；默认 https://github.com/<repo>.git（GitHub Enterprise、SSH、测试）。 */
  remoteUrl: z.string().optional(),
  /** implement 作业的验证命令（design §7 W3）。 */
  testCommand: z.string().optional(),
  /** 是否处理 fork 来的 PR；默认关闭。 */
  allowForks: z.boolean().default(false),
  /** `ready` 作业从哪个分支起步；默认仓库的默认分支。 */
  baseBranch: z.string().optional(),
  review: z
    .object({
      enabled: z.boolean().default(true),
      maxChangedFiles: z.number().int().positive().default(40),
      maxDiffLines: z.number().int().positive().default(4000),
      minSeverity: z.enum(["nit", "minor", "major", "blocking"]).default("minor"),
    })
    .prefault({}),
  triage: z
    .object({
      enabled: z.boolean().default(true),
      minConfidence: z.number().min(0).max(1).default(0.6),
      /** 仓库里不存在、配置里也没声明的标签绝不臆造，除非这里为 true。 */
      createMissingLabels: z.boolean().default(false),
      labels: z.record(z.string(), labelDefinition).prefault({}),
      /** 谁有权通过开 issue 触发 triage；为空表示不限制（design §8.1）。 */
      allowedAssociations: z.array(z.string()).default([]),
      /** 所有标签都低于 minConfidence 时使用的标签；仅在它已存在时才会被应用。 */
      fallbackLabel: z.string().default("needs-triage"),
      /** 成本护栏：每仓库每滚动 24h 的 triage 作业数（design §9.5）。 */
      maxPerDay: z.number().int().positive().default(50),
      /** 把契约里的澄清提问作为 issue 评论发出。 */
      postComment: z.boolean().default(false),
    })
    .prefault({}),
  ready: z
    .object({
      label: z.string().default("ready"),
      /**
       * 谁有权授权开工：打标签的人必须持有这里列出的仓库权限之一。webhook payload 只带打标签者的
       * login、不带他与仓库的关联身份，所以判定放在作业时做一次权威的权限查询（design §8.1）。
       */
      allowedPermissions: z.array(z.enum(["admin", "write", "read", "none"])).default(["admin", "write"]),
      /** 显式白名单，跳过权限查询（用于 bot 或服务账号）。 */
      allowedUsers: z.array(z.string()).default([]),
      implement: z
        .object({
          enabled: z.boolean().default(true),
          /** 开工前先在 issue 上发一条"已受理"。 */
          ackComment: z.boolean().default(true),
        })
        .prefault({}),
    })
    .prefault({}),
});

const schema = z.object({
  github: z
    .object({
      apiBase: z.string().min(1).default("https://api.github.com"),
      tokenEnv: z.string().min(1).default("GHW_GITHUB_TOKEN"),
    })
    .prefault({}),
  listen: z
    .object({
      /** 投递改由转发通道承载时，用它彻底关掉 HTTP 入口。 */
      enabled: z.boolean().default(true),
      host: z.string().min(1).default("127.0.0.1"),
      port: z.number().int().min(0).max(65535).default(8080),
      path: z.string().min(1).default("/webhook"),
      /**
       * 保存 webhook secret 的**环境变量名**（旧写法，保留兼容）。
       *
       * 新写法是直接插值：`"secret": "${GHW_WEBHOOK_SECRET}"`——整个字符串就是一个环境变量
       * 引用，载入时替换成它的值。两者可以共存，`secret` 优先。
       */
      secretEnv: z.string().min(1).default("GHW_WEBHOOK_SECRET"),
      /**
       * 内联 secret，或环境变量引用（`${NAME}`）；设置后优先于 secretEnv。
       *
       * 引用在载入时展开：变量没设置就直接报错，而不是把 `${NAME}` 当成 secret 用——
       * 那样验签会永远失败，而且看不出原因。
       */
      secret: z.string().min(1).optional(),
      /** X-GitHub-Hook-ID 白名单；非空时只接受这些 hook 的投递（design §5.1）。 */
      hookIdAllowlist: z.array(z.string()).default([]),
      /** 端口被占时 bind-or-skip 的重试退避：起始间隔与上限（C3）。 */
      rebindBaseMs: z.number().int().positive().default(1500),
      rebindMaxMs: z.number().int().positive().default(60_000),
    })
    .prefault({}),
  store: z.object({ dbPath: z.string().optional() }).prefault({}),
  agents: z
    .object({
      review: z.string().default("gh-review"),
      triage: z.string().default("gh-triage"),
      implement: z.string().default("gh-implement"),
    })
    .prefault({}),
  /**
   * 转发通道（ADR 0004，spec #22）：插件自己创建 dev webhook 并持有事件流，不再需要外部的
   * `gh webhook forward` 进程。它是 HTTP 监听器的补充而非替代：除非操作者刻意关端口，
   * `listen.enabled` 仍为 true。
   */
  forward: z
    .object({
      enabled: z.boolean().default(true),
      /** 只订阅 router 真正处理的事件类型；多订只会产出 ignored 投递。 */
      events: z.array(z.string().min(1)).min(1).default(["pull_request", "issues"]),
    })
    .prefault({}),
  limits: z
    .object({
      /** 并发作业数；默认 1，串行是刻意的（design §9.3）。 */
      concurrency: z.number().int().min(1).max(4).default(1),
      /** 队列上限；溢出按优先级丢弃（design §9.5）。 */
      queueMax: z.number().int().positive().default(200),
      perJobUsd: z.number().positive().default(1),
      dailyUsd: z.number().positive().default(10),
      /** 两次写之间的最小间隔；GitHub 要求 ≥1s（design §5.4）。 */
      writeMinIntervalMs: z.number().int().positive().default(1200),
      reviewTimeoutMs: z.number().int().positive().default(600_000),
      triageTimeoutMs: z.number().int().positive().default(300_000),
      /** 有界重试：会话超时默认只重试一次（design §9.3）。 */
      maxAttempts: z.number().int().min(1).max(5).default(2),
      /**
       * 与美元闸门并行的 token 上限：不少 provider（含本机）根本不上报成本，
       * 只看美元那道闸门会永远沉睡。
       */
      perJobTokens: z.number().int().positive().default(2_000_000),
      dailyTokens: z.number().int().positive().default(20_000_000),
      implementTimeoutMs: z.number().int().positive().default(1_800_000),
    })
    .prefault({}),
  repos: z.record(z.string(), repoConfig).prefault({}),
  /** Design §10：该值为 true 时写动作只记日志、不发出。 */
  dryRun: z.boolean().default(true),
  /**
   * 日志落盘路径：缺省 = 状态目录下 ghw.log，`"off"` 关闭。与 logLevel 一样在 setup 时读取一次，
   * 改动需重启生效（design §10）。
   */
  logFile: z.string().min(1).optional(),
  logLevel: z.enum(["info", "warn", "error"]).default("info"),
});

/** 校验并填过默认值的完整配置；使用方拿到的每个字段都已是最终值。 */
export type Config = z.infer<typeof schema>;
/** 单个仓库的配置（repos 映射的值）。 */
export type RepoConfig = z.infer<typeof repoConfig>;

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

/**
 * 环境变量引用：整个字符串就是一个 `${NAME}`。
 *
 * 只认**整串**引用，是因为配置里有一类值天然带 `${}`——仓库自己的测试命令
 * （`"testCommand": "npm test ${FLAGS}"`）。整串规则让那些命令原样通过，
 * 而 `secret` 这种场景（本仓库的主要诉求）100% 覆盖。
 */
const ENV_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** 转义：`$${NAME}` 表示字面量 `${NAME}`。 */
const ESCAPED_ENV_REFERENCE = /^\$\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/**
 * 这些键的值是**环境变量的名字**，不是它指向的值，所以不插值。
 * （`github.tokenEnv` 指 token，`listen.secretEnv` 指 secret。）
 */
const ENV_NAME_KEYS = new Set(["tokenEnv", "secretEnv"]);

/**
 * 把一个字符串里的环境变量引用换成实际值。
 *
 * 变量没设置（或为空）时抛 ConfigError 并指明是哪个键、哪个变量——配置写错要在启动时
 * 就失败，而不是留一个字面量 `${NAME}` 让它静默地错下去。
 */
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

/** 递归地插值配置里的所有字符串值；键不插值（仓库名之类）。 */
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

/**
 * 校验任意已解析的 JSON 值：环境变量引用先展开，随后顶层未知键或 schema 不符都直接抛
 * ConfigError（fail-fast）。
 *
 * 展开在校验之前，所以插值后的值照样受 schema 约束（secret 插值成空串会被 min(1) 拦下）。
 */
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

/**
 * Fail-fast：没有 webhook secret 就无法验签，宁可不启动（design §8.1）。
 *
 * 两种写法都认：`listen.secret`（可以是 `${ENV}` 引用，载入时已展开）与
 * `listen.secretEnv`（环境变量的名字）。
 */
export function resolveSecret(config: Config, env: NodeJS.ProcessEnv = process.env): string {
  const secret = config.listen.secret ?? env[config.listen.secretEnv];
  if (!secret || secret.length === 0) {
    throw new ConfigError(
      `webhook secret is not configured: set listen.secret (e.g. "\${GHW_WEBHOOK_SECRET}") or the ${config.listen.secretEnv} environment variable`,
    );
  }
  return secret;
}
