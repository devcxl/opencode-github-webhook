import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfigFile, resolveSecret, validateConfig } from "../src/core/config.ts";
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
