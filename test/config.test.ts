import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfigFile, resolveSecret, validateConfig } from "../src/config.ts";
import { tempDir } from "./helpers.ts";

describe("config", () => {
  test("applies defaults for an empty object", () => {
    const config = validateConfig({});
    expect(config.listen.port).toBe(8080);
    expect(config.listen.host).toBe("127.0.0.1");
    expect(config.listen.path).toBe("/webhook");
    expect(config.limits.concurrency).toBe(1);
    expect(config.dryRun).toBe(true);
    expect(config.agents.review).toBe("gh-review");
    expect(config.repos).toEqual({});
  });

  test("keeps a repository block and its nested defaults", () => {
    const config = validateConfig({ repos: { "devcxl/xxxxxxxx": { review: { maxChangedFiles: 5 } } } });
    const repo = config.repos["devcxl/xxxxxxxx"];
    expect(repo?.review.maxChangedFiles).toBe(5);
    expect(repo?.review.minSeverity).toBe("minor");
    expect(repo?.ready.label).toBe("ready");
    expect(repo?.allowForks).toBe(false);
  });

  test("both ingresses are on by default, and the forward channel subscribes to what we route", () => {
    const config = validateConfig({});
    expect(config.listen.enabled).toBe(true);
    expect(config.forward.enabled).toBe(true);
    expect(config.forward.events).toEqual(["pull_request", "issues"]);
  });

  test("rejects an empty or non-string forward event list", () => {
    expect(() => validateConfig({ forward: { events: [] } })).toThrow(ConfigError);
    expect(() => validateConfig({ forward: { events: [""] } })).toThrow(ConfigError);
    expect(() => validateConfig({ forward: { events: ["issues", 7] } })).toThrow(ConfigError);
  });

  test("rejects unknown top-level keys (typo protection)", () => {
    expect(() => validateConfig({ dryrun: true })).toThrow(ConfigError);
  });

  test("rejects wrong types", () => {
    expect(() => validateConfig({ listen: { port: "8080" } })).toThrow(ConfigError);
    expect(() => validateConfig({ limits: { concurrency: 99 } })).toThrow(ConfigError);
  });

  test("accepts logFile as a path or off, and rejects non-strings", () => {
    expect(validateConfig({ logFile: "off" }).logFile).toBe("off");
    expect(validateConfig({ logFile: "/var/log/ghw.log" }).logFile).toBe("/var/log/ghw.log");
    expect(validateConfig({}).logFile).toBeUndefined();
    expect(() => validateConfig({ logFile: 7 })).toThrow(ConfigError);
    expect(() => validateConfig({ logFile: "" })).toThrow(ConfigError);
  });

  test("reports invalid JSON with the file path", () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, "{ not json }");
    expect(() => loadConfigFile(path)).toThrow(/not valid JSON/);
  });

  test("reports a missing file with the file path", () => {
    expect(() => loadConfigFile(join(tempDir(), "missing.json"))).toThrow(/cannot read config file/);
  });

  test("prefers the inline secret over the environment", () => {
    const config = validateConfig({ listen: { secret: "inline" } });
    expect(resolveSecret(config, { GHW_WEBHOOK_SECRET: "from-env" })).toBe("inline");
  });

  test("falls back to the configured environment variable", () => {
    const config = validateConfig({ listen: { secretEnv: "CUSTOM_SECRET" } });
    expect(resolveSecret(config, { CUSTOM_SECRET: "from-env" })).toBe("from-env");
  });

  test("refuses to start without a secret", () => {
    expect(() => resolveSecret(validateConfig({}), {})).toThrow(/webhook secret is not configured/);
  });
});

describe("config: environment variable references", () => {
  const env = { GHW_WEBHOOK_SECRET: "s3cr3t", FLAGS: "--fast" };

  test("a whole-string reference is replaced by the variable's value", () => {
    const config = validateConfig({ listen: { secret: "${GHW_WEBHOOK_SECRET}" } }, env);
    expect(config.listen.secret).toBe("s3cr3t");
    expect(resolveSecret(config, {})).toBe("s3cr3t");
  });

  test("references work in nested values and in lists", () => {
    const config = validateConfig(
      { repos: { "devcxl/xxxxxxxx": { baseBranch: "${GHW_WEBHOOK_SECRET}" } }, forward: { events: ["${GHW_WEBHOOK_SECRET}"] } },
      env,
    );
    expect(config.repos["devcxl/xxxxxxxx"]?.baseBranch).toBe("s3cr3t");
    expect(config.forward.events).toEqual(["s3cr3t"]);
  });

  test("an unset (or empty) variable fails loudly instead of leaving the literal behind", () => {
    expect(() => validateConfig({ listen: { secret: "${NOPE}" } }, env)).toThrow(/NOPE/);
    expect(() => validateConfig({ listen: { secret: "${NOPE}" } }, env)).toThrow(/listen\.secret/);
    expect(() => validateConfig({ listen: { secret: "${EMPTY}" } }, { EMPTY: "" })).toThrow(/EMPTY/);
  });

  test("a reference inside a longer string is left alone (shell commands use ${...})", () => {
    const config = validateConfig({ repos: { "devcxl/xxxxxxxx": { testCommand: "npm test ${FLAGS}" } } }, env);
    expect(config.repos["devcxl/xxxxxxxx"]?.testCommand).toBe("npm test ${FLAGS}");
  });

  test("$${NAME} is an escaped literal", () => {
    const config = validateConfig({ listen: { secret: "$${GHW_WEBHOOK_SECRET}" } }, env);
    expect(config.listen.secret).toBe("${GHW_WEBHOOK_SECRET}");
  });

  test("keys that name a variable are not interpolated", () => {
    const config = validateConfig(
      { github: { tokenEnv: "${GHW_GITHUB_TOKEN}" }, listen: { secretEnv: "${GHW_WEBHOOK_SECRET}" } },
      env,
    );
    expect(config.github.tokenEnv).toBe("${GHW_GITHUB_TOKEN}");
    expect(config.listen.secretEnv).toBe("${GHW_WEBHOOK_SECRET}");
  });

  test("the config file is interpolated on load too", () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ listen: { secret: "${GHW_WEBHOOK_SECRET}" } }));
    expect(loadConfigFile(path, env).listen.secret).toBe("s3cr3t");
    expect(() => loadConfigFile(path, {})).toThrow(/GHW_WEBHOOK_SECRET/);
  });
});
