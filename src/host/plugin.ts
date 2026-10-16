import { Plugin } from "@opencode/plugin";
import { ConfigError, loadConfigFile, resolveSecret } from "../core/config.ts";
import { createLogger } from "../core/log.ts";
import { defaultConfigPath, defaultDbPath } from "../core/state.ts";
import { openDatabase } from "../core/store/db.ts";
import { createWorkerLoop } from "./loop.ts";
import { createReceiver } from "./receiver.ts";
import { registerControlPlane } from "./rpc.ts";

/**
 * M0 host wiring (design §2, §9.1).
 *
 * One plugin instance exists per opencode location; the first instance to bind the listen port
 * serves the webhooks, every instance may claim jobs from the shared queue, and the instance that
 * does not get the port keeps retrying with an exponential backoff.
 */
export default Plugin.define({
  id: "github-webhook",
  async setup(ctx) {
    const configPath = typeof ctx.options.configPath === "string" ? ctx.options.configPath : defaultConfigPath();
    const config = loadConfigFile(configPath);
    const logger = createLogger({ level: config.logLevel });

    try {
      resolveSecret(config);
    } catch (error) {
      if (error instanceof ConfigError) logger.error("plugin cannot start", { error: error.message, configPath });
      throw error;
    }

    const secret = resolveSecret(config);
    const dbPath = config.store.dbPath ?? defaultDbPath();
    const db = openDatabase(dbPath);

    const receiver = createReceiver({ config, db, logger, secret });
    const loop = createWorkerLoop({ config, db, logger });
    receiver.start();
    loop.start();

    const control = await registerControlPlane({ ctx, db, logger, receiver, loop, config, configPath, dbPath });

    logger.info("github-webhook ready", {
      configPath,
      dbPath,
      dryRun: config.dryRun,
      listener: receiver.port ?? "unbound",
      repos: Object.keys(config.repos),
    });

    return async () => {
      if (control) await control.dispose();
      await loop.stop();
      receiver.stop();
      db.close();
      logger.info("github-webhook stopped");
    };
  },
});
