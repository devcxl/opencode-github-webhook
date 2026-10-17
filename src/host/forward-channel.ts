import type { Database } from "bun:sqlite";
import type { Config } from "../core/config.ts";
import type { GitHubClient } from "../core/github/client.ts";
import type { Logger } from "../core/log.ts";
import { createDeliveryHandler, type DeliveryHandler } from "./delivery.ts";
import { decodeDelivery, decodeFrame, encodeReceipt, frameHeaders, type ForwardFrame } from "./forward-frames.ts";
import { createHookLifecycle, isForbidden, messageOf } from "./forward-hooks.ts";

export { FORWARDER_URL_PREFIX } from "./forward-hooks.ts";
export type { ForwardFrame } from "./forward-frames.ts";

/**
 * 转发通道（ADR 0004，spec #22）：插件自己创建 dev webhook，拨通 GitHub 交回的 WebSocket，
 * 再把每一帧送进与 HTTP 监听器相同的 delivery handler。因此实时事件既不需要外部
 * `gh webhook forward`，也不需要监听端口。
 *
 * 协议取自 `cli/gh-webhook` v0.2.0（`webhook/create_webhook.go`、`webhook/forward.go`）；
 * ADR 0004 记录了契约、出处与已接受的代价。本文件是每仓库的连接状态机：线格式在
 * `forward-frames.ts`，dev webhook 的一生在 `forward-hooks.ts`。
 */

/**
 * 每仓库的连接状态：`disabled` 配置未开启；`starting` 正在创建 dev webhook；`connected` 已连通；
 * `degraded` 断开并等待重连；`unavailable` 账号或 token 权限不足、重试无用；`stopped` 已停止。
 */
export type ChannelState = "disabled" | "starting" | "connected" | "degraded" | "unavailable" | "stopped";

/** 一个仓库的连接快照，供 status RPC 与就绪日志读取。 */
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

/** 转发通道的控制面：每仓库一条连接，启动与失败都只记日志，不阻塞调用方。 */
export interface ForwardChannel {
  /** 为每个配置的仓库启动一条连接。不阻塞；失败只记日志。 */
  start(): void;
  /** 关闭所有 socket 并停掉通道。 */
  stop(): Promise<void>;
  status(): ChannelReport[];
}

/**
 * 为每个配置的仓库建立转发连接。`token` 需要 webhook 写权限；`secret` 写进 hook 并用来校验
 * GitHub 送来的 delivery，与 HTTP 入口共用同一个值。
 */
export function createForwardChannel(options: {
  config: Config;
  db: Database;
  logger: Logger;
  github: GitHubClient;
  secret: string;
  token: string;
  now?: () => number;
  /** 异常断开后的重连退避（测试用毫秒级）。 */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}): ForwardChannel {
  const { config, db, logger, github, secret, token } = options;
  const now = options.now ?? Date.now;

  const hooks = createHookLifecycle({ github, logger, secret, events: config.forward.events });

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
  /** 每仓库一条活跃连接，delivery handler 绑定在该 hook 的身份上。 */
  const live = new Map<string, { socket: WebSocket; hookId: number; deliver: DeliveryHandler }>();
  /** 每仓库我们创建的 hook：重连时重新拨号，不重建 hook。 */
  const knownHooks = new Map<string, { hookId: number; wsUrl: string }>();
  /** 已知 hook 处于 active 的仓库；这些仓库重连时只需拿回流。 */
  const activated = new Set<string>();
  const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const disconnects = new Map<string, number>();
  let stopping = false;
  const reconnectBaseMs = options.reconnectBaseMs ?? 5_000;
  const reconnectMaxMs = options.reconnectMaxMs ?? 60_000;

  const report = (repo: string): ChannelReport => reports.get(repo)!;

  /**
   * 来自我们自己 dev webhook 的 delivery 必须通过操作者配置的 hook-id 白名单，所以刚创建的 id
   * 也算已知。没有这一步，白名单恰好会拒掉这个组件存在就是为了接收的那些事件。
   */
  function deliveryFor(hookId: number): DeliveryHandler {
    const allowlist = config.listen.hookIdAllowlist;
    const ownHookId = String(hookId);
    const effective =
      allowlist.length > 0 && !allowlist.includes(ownHookId) ? [...allowlist, ownHookId] : allowlist;
    if (effective !== allowlist) {
      logger.info("转发通道：已把自身 hook id 加入配置的 allowlist", {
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

  /**
   * GitHub 会把状态码显示在 hook 的 delivery 页面上：receipt 是操作者（在本地日志之外）看到
   * 我们是否收下该事件的窗口。
   */
  function sendReceipt(repo: string, socket: WebSocket, result: { status: number; body: Record<string, unknown> }): void {
    try {
      socket.send(encodeReceipt(result));
    } catch (error) {
      // socket 可能正在关闭而帧才处理到一半；delivery 已经记在本地，receipt 写不出去不能拖垮通道。
      logger.warn("转发通道：无法写回 receipt", { repo, status: result.status, error });
    }
  }

  /** 解出一帧交给该仓库的 delivery handler，并把结果作为 receipt 回写（GitHub 会展示它）。 */
  function handleFrame(repo: string, message: string | Uint8Array): void {
    const connection = live.get(repo);
    if (!connection) {
      // 断连与重连之间到达的帧无处可去：GitHub 不重投，记下它为什么被丢。
      logger.debug("转发通道：frame 到达时没有活跃连接，已丢弃", {
        repo,
        bytes: typeof message === "string" ? message.length : message.byteLength,
      });
      return;
    }
    const state = report(repo);
    let frame: ForwardFrame;
    try {
      frame = decodeFrame(message);
    } catch (error) {
      state.lastError = "frame is not JSON";
      logger.warn("转发通道：收到的 frame 不是 JSON", { repo, error });
      return;
    }

    const { headers, raw } = decodeDelivery(frame);
    if (!headers.get("x-github-event")) {
      logger.warn("转发通道：收到的 frame 缺少 GitHub 头", {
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
    logger.debug("转发通道：receipt 已回写", {
      repo,
      event: state.lastEvent,
      deliveryId: headers.get("x-github-delivery"),
      status: result.status,
    });
  }

  /**
   * 建 hook 并拨号：先清扫陈旧的 dev webhook，再创建新 hook，socket 打开后才激活它。
   * 403 说明该账号或 token 权限用不了转发预览，重试无用，仓库停在 `unavailable`。
   */
  async function connect(repo: string): Promise<void> {
    const state = report(repo);
    if (stopping) return;

    if (config.dryRun) {
      state.state = "stopped";
      logger.info("转发通道：dry run，本会创建 dev webhook", { repo, events: config.forward.events });
      return;
    }

    logger.debug("转发通道：开始建立连接", { repo, events: config.forward.events });
    try {
      const swept = await hooks.sweepStale(repo);
      state.staleDeleted += swept.deleted;
      if (swept.listFailed) state.lastError = "hook list failed";
      logger.debug("转发通道：陈旧 hook 清扫完成", {
        repo,
        deleted: swept.deleted,
        listFailed: swept.listFailed,
      });
      const hook = await hooks.create(repo);
      const hookId = Number(hook.id);
      const wsUrl = hook.ws_url;
      if (!Number.isFinite(hookId) || !wsUrl) {
        state.state = "unavailable";
        state.lastError = "hook response has no id or ws_url";
        logger.error("转发通道：无法使用 GitHub 返回的 hook", { repo, hook });
        return;
      }
      state.hookId = hookId;

      knownHooks.set(repo, { hookId, wsUrl });
      dial(repo, hookId, wsUrl, true);
    } catch (error) {
      const message = (error as Error).message;
      state.lastError = message;
      // 403 表示转发预览拒绝为该账号或 token 权限安装 hook：重试不可能成功，所以仓库停在
      // `unavailable`，直到操作者修好为止。
      if (isForbidden(error)) {
        state.state = "unavailable";
        logger.error("转发通道：该仓库不可用", {
          repo,
          error,
          hint: "the token needs webhook write access (repo scope, or Webhooks: Read and write)",
        });
        return;
      }
      state.state = "degraded";
      logger.error("转发通道：无法建立连接", { repo, error });
    }
  }

  /**
   * 拨通 hook 的 WebSocket。`activate` 只对新建的 hook 为真：重连只是把流拿回来，hook 早已激活。
   */
  function dial(repo: string, hookId: number, wsUrl: string, activate: boolean): void {
    const state = report(repo);
    logger.debug("转发通道：正在拨号", { repo, hookId, activate });
    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl, { headers: { authorization: token } });
    } catch (error) {
      state.state = "degraded";
      state.lastError = (error as Error).message;
      logger.error("转发通道：无法拨通 dev webhook", { repo, hookId, error });
      scheduleReconnect(repo, null, "dial failed");
      return;
    }
    live.set(repo, { socket, hookId, deliver: deliveryFor(hookId) });

    socket.onopen = () => {
      const previous = state.state;
      disconnects.delete(repo);
      state.lastError = null;
      if (!activate) {
        state.state = "connected";
        logger.info("转发通道：已重连", { repo, hookId });
        logger.debug("转发通道：连接状态迁移", { repo, hookId, from: previous, to: "connected", activate });
        return;
      }
      // 先连接、后激活：socket 起来之前投递的事件会丢。
      void hooks
        .activate(repo, hookId)
        .then(() => {
          activated.add(repo);
          state.state = "connected";
          state.lastError = null;
          logger.info("转发通道：已连接", { repo, hookId, events: config.forward.events });
          logger.debug("转发通道：连接状态迁移", { repo, hookId, from: previous, to: "connected", activate });
        })
        .catch((error) => {
          state.lastError = messageOf(error);
          if (isForbidden(error)) {
            // 激活不了的 hook 等同于不可用：直接说出来，而不是永远停在 `starting` 却收不到任何事件。
            state.state = "unavailable";
            logger.error("转发通道：无法激活 dev webhook", {
              repo,
              hookId,
              error,
              hint: "the token needs webhook write access (repo scope, or Webhooks: Read and write)",
            });
            try {
              socket.close(1000, "unavailable");
            } catch (closeError) {
              logger.debug("转发通道：无法关闭 socket", { repo, closeError });
            }
            return;
          }
          logger.error("转发通道：无法激活 hook", { repo, hookId, error });
          scheduleReconnect(repo, null, "activation failed");
        });
    };
    socket.onmessage = (event) => handleFrame(repo, event.data as string | Uint8Array);
    socket.onerror = (event) => {
      logger.warn("转发通道：socket 出错", { repo, hookId, event: String(event) });
    };
    socket.onclose = (event) => {
      const previous = state.state;
      live.delete(repo);
      if (state.state === "unavailable") {
        // hook 不是我们能激活的；继续如实上报，而不是报成一次干净的停止。
        logger.info("转发通道：连接已关闭", { repo, hookId, code: event.code, state: "unavailable" });
        logger.debug("转发通道：连接状态迁移", {
          repo,
          hookId,
          from: previous,
          to: "unavailable",
          code: event.code,
          reason: event.reason,
        });
        return;
      }
      if (stopping || event.code === 1000) {
        state.state = "stopped";
        logger.info("转发通道：连接已关闭", { repo, hookId, code: event.code });
        logger.debug("转发通道：连接状态迁移", {
          repo,
          hookId,
          from: previous,
          to: "stopped",
          code: event.code,
          reason: event.reason,
          stopping,
        });
        return;
      }
      scheduleReconnect(repo, event.code, event.reason);
    };
  }

  /**
   * 异常断开后按指数退避重拨，上限封顶。不重建 hook：它的 WebSocket 端点能扛住断连，重建只会
   * 让每次网络抖动都折腾一遍 hook。如果端点真的没了，仓库会留在 `degraded` 且可见。
   */
  function scheduleReconnect(repo: string, code: number | null, reason: string): void {
    if (stopping) return;
    const attempt = (disconnects.get(repo) ?? 0) + 1;
    disconnects.set(repo, attempt);
    const delay = Math.min(reconnectBaseMs * 2 ** (attempt - 1), reconnectMaxMs);
    const state = report(repo);
    const previous = state.state;
    state.state = "degraded";
    logger.warn("转发通道：连接断开，将重连", {
      repo,
      code,
      reason,
      attempt,
      retryInMs: delay,
    });
    logger.debug("转发通道：重连已排定", {
      repo,
      from: previous,
      to: "degraded",
      code,
      reason,
      attempt,
      retryInMs: delay,
      activate: !activated.has(repo),
    });
    const timer = setTimeout(() => {
      reconnectTimers.delete(repo);
      const known = knownHooks.get(repo);
      if (stopping || !known) return;
      // 从未激活成功的 hook 在重拨后仍然需要激活。
      dial(repo, known.hookId, known.wsUrl, !activated.has(repo));
    }, delay);
    reconnectTimers.set(repo, timer);
  }

  return {
    start() {
      if (!config.forward.enabled) {
        logger.info("转发通道：配置未启用");
        return;
      }
      if (Object.keys(config.repos).length === 0) {
        logger.info("转发通道：没有配置仓库");
        return;
      }
      logger.info("转发通道：启动中", { repos: Object.keys(config.repos), events: config.forward.events });
      for (const repo of Object.keys(config.repos)) void connect(repo);
    },

    async stop() {
      stopping = true;
      logger.debug("转发通道：正在停止", {
        live: [...live.keys()],
        knownHooks: [...knownHooks.keys()],
      });
      for (const [repo, timer] of [...reconnectTimers.entries()]) {
        clearTimeout(timer);
        reconnectTimers.delete(repo);
      }
      for (const [repo, connection] of [...live.entries()]) {
        live.delete(repo);
        try {
          connection.socket.close(1000, "plugin stopped");
        } catch (error) {
          logger.warn("转发通道：无法关闭 socket", { repo, error });
        }
        report(repo).state = "stopped";
      }
      // 已知的每个 hook 都要删掉，而不只是还连着的那几个：否则刚建好就断连（或在退避等待中）的
      // hook 会在停止后留下来。
      for (const [repo, known] of [...knownHooks.entries()]) {
        knownHooks.delete(repo);
        activated.delete(repo);
        const outcome = await hooks.remove(repo, known.hookId);
        if (outcome !== "failed") {
          logger.info("转发通道：已释放 dev webhook", { repo, hookId: known.hookId, outcome });
        }
        report(repo).state = "stopped";
      }
    },

    status() {
      return [...reports.values()].map((state) => ({ ...state }));
    },
  };
}
