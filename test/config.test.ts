import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfigFile, resolveSecret, resolveToken, validateConfig } from "../src/config.ts";
import { tempDir } from "./helpers.ts";

describe("config", () => {
  test("applies defaults for an empty object", () => {
    const config = validateConfig({});
    expect(config.listen.port).toBe(8080);
    expect(config.listen.host).toBe("127.0.0.1");
    expect(config.listen.path).toBe("/webhook");
    expect(config.listen.enabled).toBe(false);
    expect(config.forward.enabled).toBe(true);
    expect(config.autoDetectRepo).toBe(true);
    expect(config.events).toEqual({ workflow_run: ["completed"] });
    expect(config.repos).toBeUndefined();
    expect(config.session.agent).toBe("build");
    expect(config.queueMax).toBe(200);
  });

  test("accepts explicit repo rules and session settings", () => {
    const config = validateConfig({
      repos: {
        "devcxl/opencode-github-webhook": {
          workflow_run: ["completed"],
          pull_request: ["opened", "synchronize"],
          issues: [],
        },
      },
      session: { id: "ses_1", model: "provider/model", directory: "/tmp/x" },
    });
    expect(config.repos?.["devcxl/opencode-github-webhook"]?.workflow_run).toEqual(["completed"]);
    expect(config.repos?.["devcxl/opencode-github-webhook"]?.issues).toEqual([]);
    expect(config.session.id).toBe("ses_1");
    expect(config.session.model).toBe("provider/model");
    expect(config.session.directory).toBe("/tmp/x");
  });

  test("rejects malformed repos, events and wrong types", () => {
    expect(() => validateConfig({ repos: { "not-a-repo": { workflow_run: ["completed"] } } })).toThrow(ConfigError);
    expect(() => validateConfig({ events: {} })).toThrow(ConfigError);
    expect(() => validateConfig({ listen: { port: "8080" } })).toThrow(ConfigError);
    expect(() => validateConfig({ queueMax: 0 })).toThrow(ConfigError);
  });

  test("rejects unknown top-level keys (typo protection)", () => {
    expect(() => validateConfig({ dryrun: true })).toThrow(ConfigError);
  });

  test("accepts logFile as a path or off, and rejects non-strings", () => {
    expect(validateConfig({ logFile: "off" }).logFile).toBe("off");
    expect(validateConfig({ logFile: "/var/log/ghw.log" }).logFile).toBe("/var/log/ghw.log");
    expect(validateConfig({}).logFile).toBeUndefined();
    expect(() => validateConfig({ logFile: 7 })).toThrow(ConfigError);
    expect(() => validateConfig({ logFile: "" })).toThrow(ConfigError);
  });

  test("reports invalid JSON and missing files with the file path", () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, "{ not json }");
    expect(() => loadConfigFile(path)).toThrow(/not valid JSON/);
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

  test("secret is optional at schema level (only HTTP requires it)", () => {
    expect(resolveSecret(validateConfig({}), {})).toBeUndefined();
  });

  test("token is optional and read from the configured env name", () => {
    expect(resolveToken(validateConfig({}), {})).toBeUndefined();
    expect(resolveToken(validateConfig({ github: { tokenEnv: "MY_TOKEN" } }), { MY_TOKEN: "t" })).toBe("t");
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
      { session: { id: "${GHW_WEBHOOK_SECRET}" }, events: { workflow_run: ["${GHW_WEBHOOK_SECRET}"] } },
      env,
    );
    expect(config.session.id).toBe("s3cr3t");
    expect(config.events).toEqual({ workflow_run: ["s3cr3t"] });
  });

  test("an unset variable fails loudly instead of leaving the literal behind", () => {
    expect(() => validateConfig({ listen: { secret: "${NOPE}" } }, env)).toThrow(/NOPE/);
    expect(() => validateConfig({ listen: { secret: "${NOPE}" } }, env)).toThrow(/listen\.secret/);
    expect(() => validateConfig({ listen: { secret: "${EMPTY}" } }, { EMPTY: "" })).toThrow(/EMPTY/);
  });

  test("a reference inside a longer string is left alone", () => {
    const config = validateConfig({ session: { title: "build ${FLAGS}" } }, env);
    expect(config.session.title).toBe("build ${FLAGS}");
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
