import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { GitHubClient } from "../core/github/client.ts";
import { parseRepo } from "../core/github/pulls.ts";
import type { Logger } from "../core/log.ts";
import { createDeliveryHandler, type DeliveryHandler } from "./delivery.ts";

/**
 * The forward channel (ADR 0004, spec #22): the plugin creates the dev webhook itself, dials the
 * WebSocket GitHub hands back, and feeds every frame through the same delivery handler as the HTTP
 * listener. Real-time events therefore need no external `gh webhook forward` and no listening port.
 *
 * The protocol is taken from `cli/gh-webhook` v0.2.0 (`webhook/create_webhook.go`,
 * `webhook/forward.go`); ADR 0004 records the contract, its provenance and the accepted risks.
 */

export type ChannelState = "disabled" | "starting" | "connected" | "degraded" | "unavailable" | "stopped";

export interface ChannelReport {
  repo: string;
  hookId: number | null;
  state: ChannelState;
  received: number;
  lastEvent: string | null;
  lastEventAt: number | null;
  lastError: string | null;
  staleDeleted: number;
}

export interface ForwardChannel {
  /** Starts one connection per configured repository. Does not block; failures are logged. */
  start(): void;
  /** Closes every socket and stops the channel. */
  stop(): Promise<void>;
  status(): ChannelReport[];
}

/** GitHub's forwarding service puts its hook on this host; that is what the sweep looks for. */
export const FORWARDER_URL_PREFIX = "https://webhook-forwarder.github.com";

/**
 * The wire shape of every frame, in both directions (see ADR 0004).
 *
 * The Go client decodes with `encoding/json`, which matches field names case-insensitively — so the
 * key it writes is not guaranteed to be exactly `Header`/`Body`. Live evidence (M5 acceptance): the
 * first real frame did not carry `Header`/`Body` as spelled here and was rejected as "missing
 * X-GitHub-Event". Parsing therefore accepts the plausible spellings, and a frame we cannot read is
 * logged with its real keys instead of failing silently.
 */
export interface ForwardFrame {
  Header?: Record<string, string[]>;
  header?: Record<string, string[]>;
  headers?: Record<string, string[]>;
  Body?: string;
  body?: string;
}

function frameHeaders(frame: ForwardFrame): Record<string, string[]> | undefined {
  return frame.Header ?? frame.header ?? frame.headers;
}

function frameBody(frame: ForwardFrame): string {
  return frame.Body ?? frame.body ?? "";
}

interface HookRecord {
  id?: number;
  ws_url?: string;
  url?: string;
  config?: { url?: string };
}

function messageOf(error: unknown): string {
  return String((error as Error)?.message ?? "");
}

/** GitHub answers 404 when the hook is already gone: deleting twice is not an error. */
function isAlreadyGone(error: unknown): boolean {
  return /\bfailed with 404\b/.test(messageOf(error));
}

/** 403 is the forwarding preview declining: retrying cannot succeed. */
function isForbidden(error: unknown): boolean {
  return /\bfailed with 403\b/.test(messageOf(error));
}

function headersFromFrame(header: Record<string, string[]> | undefined): Headers {
  const headers = new Headers();
  for (const [name, values] of Object.entries(header ?? {})) {
    for (const value of Array.isArray(values) ? values : [String(values)]) headers.append(name, value);
  }
  return headers;
}

export function createForwardChannel(options: {
  config: Config;
  db: Database;
  logger: Logger;
  github: GitHubClient;
  secret: string;
  token: string;
  now?: () => number;
  /** Reconnect backoff after an abnormal disconnect (tests use milliseconds). */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}): ForwardChannel {
  const { config, db, logger, github, secret, token } = options;
  const now = options.now ?? Date.now;

  const reports = new Map<string, ChannelReport>(
    Object.keys(config.repos).map((repo) => [
      repo,
      {
        repo,
        hookId: null,
        state: config.forward.enabled ? "starting" : "disabled",
        received: 0,
        lastEvent: null,
        lastEventAt: null,
        lastError: null,
        staleDeleted: 0,
      },
    ]),
  );
  /** One live connection per repository, with the delivery handler bound to that hook's identity. */
  const live = new Map<string, { socket: WebSocket; hookId: number; deliver: DeliveryHandler }>();
  /** The hook we created per repository: a reconnect dials it again, it is not rebuilt. */
  const knownHooks = new Map<string, { hookId: number; wsUrl: string }>();
  /** Repos whose hook is known to be active; a reconnect then only needs the stream back. */
  const activated = new Set<string>();
  const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const disconnects = new Map<string, number>();
  let stopping = false;
  const reconnectBaseMs = options.reconnectBaseMs ?? 5_000;
  const reconnectMaxMs = options.reconnectMaxMs ?? 60_000;

  const report = (repo: string): ChannelReport => reports.get(repo)!;

  /**
   * A delivery from our own dev webhook must pass the operator's hook-id allowlist, so the id we
   * just created counts as known. Without this an allowlist would reject exactly the events this
   * component exists to receive.
   */
  function deliveryFor(hookId: number): DeliveryHandler {
    const allowlist = config.listen.hookIdAllowlist;
    const ownHookId = String(hookId);
    const effective =
      allowlist.length > 0 && !allowlist.includes(ownHookId) ? [...allowlist, ownHookId] : allowlist;
    if (effective !== allowlist) {
      logger.info("forward channel added its own hook id to the configured allowlist", {
        hookId,
        configured: allowlist,
      });
    }
    return createDeliveryHandler({
      config: { ...config, listen: { ...config.listen, hookIdAllowlist: effective } },
      db,
      logger,
      secret,
      ...(options.now ? { now: options.now } : {}),
    });
  }

  async function createHook(repo: string): Promise<HookRecord> {
    const { owner, name } = parseRepo(repo);
    return await github.request<HookRecord>("POST", `/repos/${owner}/${name}/hooks`, {
      body: {
        name: "cli",
        events: config.forward.events,
        active: false,
        config: { content_type: "json", insecure_ssl: "0", secret },
      },
    });
  }

  /**
   * Delete the dev webhooks an earlier run (or a crashed one) left behind.
   *
   * GitHub's forwarder hooks never expire and the platform caps 20 hooks per event type, so leaving
   * them around eventually breaks forwarding for everyone. We cannot reuse them either: the
   * `ws_url` only comes from the create response, so a stale hook is always rebuilt.
   *
   * The operator accepted (ADR 0004) that this also removes hooks a human created with
   * `gh webhook forward` — the rule stays simple and every deletion is logged with its id.
   */
  async function sweepStaleHooks(repo: string): Promise<void> {
    const state = report(repo);
    const { owner, name } = parseRepo(repo);
    let hooks: HookRecord[];
    try {
      hooks = await github.request<HookRecord[]>("GET", `/repos/${owner}/${name}/hooks`);
    } catch (error) {
      state.lastError = "hook list failed";
      logger.warn("forward channel could not list hooks to sweep; continuing", { repo, error });
      return;
    }
    const forwarderHooks = (Array.isArray(hooks) ? hooks : []).filter((hook) =>
      String(hook.config?.url ?? hook.url ?? "").startsWith(FORWARDER_URL_PREFIX),
    );
    for (const hook of forwarderHooks) {
      const id = Number(hook.id);
      if (!Number.isFinite(id)) continue;
      const outcome = await deleteForwarderHook(repo, id);
      if (outcome === "failed") continue; // logged; keep sweeping the rest
      state.staleDeleted += 1;
      logger.info("forward channel removed a stale dev webhook", { repo, hookId: id, outcome, url: hook.config?.url });
    }
    if (forwarderHooks.length > 0) {
      logger.info("forward channel swept stale dev webhooks", { repo, deleted: state.staleDeleted });
    }
  }

  /**
   * Delete one dev webhook. Idempotent: closing the socket with code 1000 makes GitHub drop the
   * hook by itself (live evidence), so a 404 means "already done", not "failed".
   */
  async function deleteForwarderHook(repo: string, hookId: number): Promise<"deleted" | "gone" | "failed"> {
    const { owner, name } = parseRepo(repo);
    try {
      await github.request("DELETE", `/repos/${owner}/${name}/hooks/${hookId}`);
      return "deleted";
    } catch (error) {
      if (isAlreadyGone(error)) return "gone";
      logger.warn("forward channel could not delete a dev webhook", { repo, hookId, error });
      return "failed";
    }
  }

  async function activateHook(repo: string, hookId: number): Promise<void> {
    const { owner, name } = parseRepo(repo);
    await github.request("PATCH", `/repos/${owner}/${name}/hooks/${hookId}`, { body: { active: true } });
  }

  /**
   * GitHub shows this status code on the hook's delivery page: the receipt is the operator's view,
   * outside the local logs, of whether we accepted the event.
   */
  function sendReceipt(repo: string, socket: WebSocket, result: { status: number; body: Record<string, unknown> }): void {
    try {
      socket.send(
        JSON.stringify({
          Status: result.status,
          Header: { "Content-Type": ["application/json"] },
          Body: Buffer.from(JSON.stringify(result.body), "utf8").toString("base64"),
        }),
      );
    } catch (error) {
      // The socket can be closing while a frame is still being handled; the delivery is already
      // recorded locally, so a failed receipt must not break the channel.
      logger.warn("forward channel could not write its receipt", { repo, status: result.status, error });
    }
  }

  function handleFrame(repo: string, message: string | Uint8Array): void {
    const connection = live.get(repo);
    if (!connection) return;
    const state = report(repo);
    let frame: ForwardFrame;
    try {
      frame = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)) as ForwardFrame;
    } catch (error) {
      state.lastError = "frame is not JSON";
      logger.warn("forward channel got a frame that is not JSON", { repo, error });
      return;
    }

    const headers = headersFromFrame(frameHeaders(frame));
    const raw = new Uint8Array(Buffer.from(frameBody(frame), "base64"));
    if (!headers.get("x-github-event")) {
      logger.warn("forward channel got a frame without GitHub headers", {
        repo,
        keys: Object.keys(frame as object),
        headerKeys: Object.keys(frameHeaders(frame) ?? {}),
      });
    }
    const result = connection.deliver({ headers, raw });

    state.received += 1;
    state.lastEvent = headers.get("x-github-event");
    state.lastEventAt = now();
    if (result.status >= 400) state.lastError = `${result.status} ${String(result.body.error ?? result.body.outcome)}`;

    sendReceipt(repo, connection.socket, result);
    logger.debug("forward channel receipt", {
      repo,
      event: state.lastEvent,
      deliveryId: headers.get("x-github-delivery"),
      status: result.status,
    });
  }

  async function connect(repo: string): Promise<void> {
    const state = report(repo);
    if (stopping) return;

    if (config.dryRun) {
      state.state = "stopped";
      logger.info("dry run: forward channel would create a dev webhook", { repo, events: config.forward.events });
      return;
    }

    try {
      await sweepStaleHooks(repo);
      const hook = await createHook(repo);
      const hookId = Number(hook.id);
      const wsUrl = hook.ws_url;
      if (!Number.isFinite(hookId) || !wsUrl) {
        state.state = "unavailable";
        state.lastError = "hook response has no id or ws_url";
        logger.error("forward channel cannot use the hook GitHub returned", { repo, hook });
        return;
      }
      state.hookId = hookId;

      knownHooks.set(repo, { hookId, wsUrl });
      dial(repo, hookId, wsUrl, true);
    } catch (error) {
      const message = (error as Error).message;
      state.lastError = message;
      // 403 is the forwarding preview declining to install a hook for this account or token scope:
      // retrying cannot succeed, so the repo stays "unavailable" until the operator fixes it.
      if (/\bfailed with 403\b/.test(message)) {
        state.state = "unavailable";
        logger.error("forward channel is not available for this repository", {
          repo,
          error,
          hint: "the token needs webhook write access (repo scope, or Webhooks: Read and write)",
        });
        return;
      }
      state.state = "degraded";
      logger.error("forward channel could not be established", { repo, error });
    }
  }

  /**
   * Dial the hook's WebSocket. `activate` is only true for a fresh hook: a reconnect just needs the
   * stream back, and the hook is already active.
   */
  function dial(repo: string, hookId: number, wsUrl: string, activate: boolean): void {
    const state = report(repo);
    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl, { headers: { authorization: token } });
    } catch (error) {
      state.state = "degraded";
      state.lastError = (error as Error).message;
      logger.error("forward channel could not dial its dev webhook", { repo, hookId, error });
      scheduleReconnect(repo, null, "dial failed");
      return;
    }
    live.set(repo, { socket, hookId, deliver: deliveryFor(hookId) });

    socket.onopen = () => {
      disconnects.delete(repo);
      state.lastError = null;
      if (!activate) {
        state.state = "connected";
        logger.info("forward channel reconnected", { repo, hookId });
        return;
      }
      // Connect first, activate second: events delivered before the socket is up would be lost.
      void activateHook(repo, hookId)
        .then(() => {
          activated.add(repo);
          state.state = "connected";
          state.lastError = null;
          logger.info("forward channel connected", { repo, hookId, events: config.forward.events });
        })
        .catch((error) => {
          state.lastError = messageOf(error);
          if (isForbidden(error)) {
            // A hook we may not activate is as good as unavailable: say so instead of sitting in
            // "starting" forever while no event can ever arrive.
            state.state = "unavailable";
            logger.error("forward channel cannot activate its dev webhook", {
              repo,
              hookId,
              error,
              hint: "the token needs webhook write access (repo scope, or Webhooks: Read and write)",
            });
            try {
              socket.close(1000, "unavailable");
            } catch (closeError) {
              logger.debug("forward channel could not close the socket", { repo, closeError });
            }
            return;
          }
          logger.error("forward channel could not activate its hook", { repo, hookId, error });
          scheduleReconnect(repo, null, "activation failed");
        });
    };
    socket.onmessage = (event) => handleFrame(repo, event.data as string | Uint8Array);
    socket.onerror = (event) => {
      logger.warn("forward channel socket error", { repo, hookId, event: String(event) });
    };
    socket.onclose = (event) => {
      live.delete(repo);
      if (state.state === "unavailable") {
        // The hook is not ours to activate; keep saying so instead of reporting a clean stop.
        logger.info("forward channel closed", { repo, hookId, code: event.code, state: "unavailable" });
        return;
      }
      if (stopping || event.code === 1000) {
        state.state = "stopped";
        logger.info("forward channel closed", { repo, hookId, code: event.code });
        return;
      }
      scheduleReconnect(repo, event.code, event.reason);
    };
  }

  /**
   * Re-dial after an abnormal disconnect with exponential backoff, capped. The hook is not rebuilt:
   * its WebSocket endpoint survives a dropped connection, and rebuilding would churn the hook on
   * every network blip. If the endpoint really is gone the repo stays `degraded` and visible.
   */
  function scheduleReconnect(repo: string, code: number | null, reason: string): void {
    if (stopping) return;
    const attempt = (disconnects.get(repo) ?? 0) + 1;
    disconnects.set(repo, attempt);
    const delay = Math.min(reconnectBaseMs * 2 ** (attempt - 1), reconnectMaxMs);
    const state = report(repo);
    state.state = "degraded";
    logger.warn("forward channel disconnected; will reconnect", {
      repo,
      code,
      reason,
      attempt,
      retryInMs: delay,
    });
    const timer = setTimeout(() => {
      reconnectTimers.delete(repo);
      const known = knownHooks.get(repo);
      if (stopping || !known) return;
      // A hook that never got activated still needs its activation after the redial.
      dial(repo, known.hookId, known.wsUrl, !activated.has(repo));
    }, delay);
    reconnectTimers.set(repo, timer);
  }

  return {
    start() {
      if (!config.forward.enabled) {
        logger.info("forward channel is disabled by configuration");
        return;
      }
      if (Object.keys(config.repos).length === 0) {
        logger.info("forward channel has no configured repository");
        return;
      }
      logger.info("forward channel starting", { repos: Object.keys(config.repos), events: config.forward.events });
      for (const repo of Object.keys(config.repos)) void connect(repo);
    },

    async stop() {
      stopping = true;
      for (const [repo, timer] of [...reconnectTimers.entries()]) {
        clearTimeout(timer);
        reconnectTimers.delete(repo);
      }
      for (const [repo, connection] of [...live.entries()]) {
        live.delete(repo);
        try {
          connection.socket.close(1000, "plugin stopped");
        } catch (error) {
          logger.warn("forward channel could not close its socket", { repo, error });
        }
        report(repo).state = "stopped";
      }
      // Every hook we know about gets deleted, not only the ones still connected: a hook created
      // just before a disconnect (or while waiting out a backoff) would otherwise survive the stop.
      for (const [repo, known] of [...knownHooks.entries()]) {
        knownHooks.delete(repo);
        activated.delete(repo);
        const outcome = await deleteForwarderHook(repo, known.hookId);
        if (outcome !== "failed") {
          logger.info("forward channel released its dev webhook", { repo, hookId: known.hookId, outcome });
        }
        report(repo).state = "stopped";
      }
    },

    status() {
      return [...reports.values()].map((state) => ({ ...state }));
    },
  };
}
