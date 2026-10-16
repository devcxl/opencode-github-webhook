import { readFileSync } from "node:fs";
import { z } from "zod";
import { defaultConfigPath } from "./state.ts";

export class ConfigError extends Error {}

const labelDefinition = z.object({
  color: z.string().optional(),
  description: z.string().optional(),
});

const repoConfig = z.object({
  /** Reuse an existing local clone instead of a full clone into the cache dir. */
  localPath: z.string().optional(),
  /** Git remote for fetching; defaults to https://github.com/<repo>.git (GitHub Enterprise, SSH, tests). */
  remoteUrl: z.string().optional(),
  /** Verification command for implement jobs (design §7 W3). */
  testCommand: z.string().optional(),
  allowForks: z.boolean().default(false),
  /** Branch that `ready` work starts from; defaults to the repository's default branch. */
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
      /** Never invent labels that do not exist in the repository unless this is true. */
      createMissingLabels: z.boolean().default(false),
      labels: z.record(z.string(), labelDefinition).prefault({}),
      /** Who may trigger triage by opening an issue; empty means "no restriction" (design §8.1). */
      allowedAssociations: z.array(z.string()).default([]),
      /** Label used when nothing reaches minConfidence; applied only if it already exists. */
      fallbackLabel: z.string().default("needs-triage"),
      /** Cost guard: triage jobs per repository per rolling 24h (design §9.5). */
      maxPerDay: z.number().int().positive().default(50),
      /** Post the clarifying question from the contract as an issue comment. */
      postComment: z.boolean().default(false),
    })
    .prefault({}),
  ready: z
    .object({
      label: z.string().default("ready"),
      /**
       * Who may authorise work: the actor who applied the label must have one of these repository
       * permissions. Webhook payloads carry the labeler's login but not their association, so the
       * check is an authoritative permission query at job time (design §8.1).
       */
      allowedPermissions: z.array(z.enum(["admin", "write", "read", "none"])).default(["admin", "write"]),
      /** Explicit allowlist that bypasses the permission query (for bots or service accounts). */
      allowedUsers: z.array(z.string()).default([]),
      implement: z
        .object({
          enabled: z.boolean().default(true),
          openDraftPR: z.boolean().default(true),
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
      /** Fixed to COMMENT while the bot uses a personal token (design §5.5). */
      reviewEvent: z.literal("COMMENT").default("COMMENT"),
    })
    .prefault({}),
  listen: z
    .object({
      /** Turn the HTTP ingress off completely when the forward channel carries the deliveries. */
      enabled: z.boolean().default(true),
      host: z.string().min(1).default("127.0.0.1"),
      port: z.number().int().min(0).max(65535).default(8080),
      path: z.string().min(1).default("/webhook"),
      /** Name of the env var that holds the webhook secret. */
      secretEnv: z.string().min(1).default("GHW_WEBHOOK_SECRET"),
      /** Inline secret; takes precedence over secretEnv when set. */
      secret: z.string().min(1).optional(),
      hookIdAllowlist: z.array(z.string()).default([]),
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
   * The forward channel (ADR 0004, spec #22): the plugin creates the dev webhook and holds the
   * event stream itself, so no external `gh webhook forward` process is needed. It is an addition
   * to the HTTP listener, not a replacement: `listen.enabled` stays true unless the operator
   * deliberately turns the port off.
   */
  forward: z
    .object({
      enabled: z.boolean().default(true),
      /** Only the events the router handles; anything else would only produce ignored deliveries. */
      events: z.array(z.string().min(1)).min(1).default(["pull_request", "issues"]),
    })
    .prefault({}),
  reconcile: z
    .object({ enabled: z.boolean().default(true), intervalMs: z.number().int().positive().default(900_000) })
    .prefault({}),
  limits: z
    .object({
      concurrency: z.number().int().min(1).max(4).default(1),
      queueMax: z.number().int().positive().default(200),
      perJobUsd: z.number().positive().default(1),
      dailyUsd: z.number().positive().default(10),
      writeMinIntervalMs: z.number().int().positive().default(1200),
      reviewTimeoutMs: z.number().int().positive().default(600_000),
      triageTimeoutMs: z.number().int().positive().default(300_000),
      /** Bounded retries: a session that times out is retried once by default (design §9.3). */
      maxAttempts: z.number().int().min(1).max(5).default(2),
      /**
       * Token ceilings alongside the dollar ones: many providers (including this machine's) report
       * no cost at all, which would leave the money guard permanently asleep.
       */
      perJobTokens: z.number().int().positive().default(2_000_000),
      dailyTokens: z.number().int().positive().default(20_000_000),
      implementTimeoutMs: z.number().int().positive().default(1_800_000),
    })
    .prefault({}),
  repos: z.record(z.string(), repoConfig).prefault({}),
  /** Design §10: writes are logged but not sent until this is false. */
  dryRun: z.boolean().default(true),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type Config = z.infer<typeof schema>;
export type RepoConfig = z.infer<typeof repoConfig>;

const KNOWN_TOP_LEVEL_KEYS = new Set(Object.keys(schema.shape));

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
    .join("; ");
}

/** Unknown top-level keys are almost always typos, so they fail loudly instead of doing nothing. */
function assertKnownKeys(raw: Record<string, unknown>): void {
  const unknown = Object.keys(raw).filter((key) => !KNOWN_TOP_LEVEL_KEYS.has(key));
  if (unknown.length > 0) {
    throw new ConfigError(`unknown config key(s): ${unknown.join(", ")}`);
  }
}

export function validateConfig(raw: unknown): Config {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("config must be a JSON object");
  }
  assertKnownKeys(raw as Record<string, unknown>);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ConfigError(`invalid config: ${formatIssues(parsed.error)}`);
  return parsed.data;
}

export function loadConfigFile(path: string = defaultConfigPath()): Config {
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
  return validateConfig(raw);
}

/** Fail-fast: a missing webhook secret means we cannot verify deliveries, so we refuse to start (design §8.1). */
export function resolveSecret(config: Config, env: NodeJS.ProcessEnv = process.env): string {
  const secret = config.listen.secret ?? env[config.listen.secretEnv];
  if (!secret || secret.length === 0) {
    throw new ConfigError(
      `webhook secret is not configured: set listen.secret or the ${config.listen.secretEnv} environment variable`,
    );
  }
  return secret;
}
