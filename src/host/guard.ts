import type { Logger } from "../core/log.ts";
import type { BotAgents } from "../core/policy/tools.ts";
import {
  agentPermissions,
  guardDecision,
  isSecretPath,
  policyForRole,
  toolPolicyFor,
  toolsToDelete,
  UNTRUSTED_CONTENT_NOTICE,
} from "../core/policy/tools.ts";

/**
 * 最外层护栏（design §8.2）：三个 bot agent 能看什么、能做什么。
 *
 * 三处，全部由 `core/policy/tools.ts` 里的纯表决定：
 * 1. `agent.transform` —— 隐藏 agent，并给它们权限与系统前言；
 * 2. session `context` hook —— 在**模型请求之前**裁掉多余工具，并声明它读到的一切都是不可信数据；
 * 3. tool `execute.before` hook 与 permission `evaluate` hook —— 拦下会读凭证、触网或在 worktree
 *    之外写入的调用。
 *
 * 仍然发生的权限 ask（任何我们没预见到的路径）一律拒绝：无人值守的 session 绝不能等待一个
 * 没人会给出的答复（M2 发现）。
 */

/** plugin editor 暴露的 agent 切片：只碰这三个字段。 */
interface GuardAgent {
  hidden?: boolean;
  system?: string;
  permissions?: unknown;
}

/** agent 编辑器：按 id 读取与就地修改（插件不能新建 agent）。 */
export interface GuardAgentEditor {
  get(id: string): GuardAgent | undefined;
  update(id: string, update: (agent: GuardAgent) => void): void;
}

/** 会话 `context` hook 的事件：本次请求的 agent、system 消息与候选工具集。 */
export interface GuardSessionContext {
  agent: string;
  system: { type: "text"; text: string }[];
  tools: Record<string, unknown>;
}

/** 工具 `execute.before` hook 的事件：即将执行的一次工具调用。 */
export interface GuardToolCall {
  tool: string;
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  input: unknown;
}

/** 权限 `evaluate` hook 的事件：可写 effect/message 就地改判。 */
export interface GuardPermissionEvaluation {
  sessionID: string;
  agent?: string;
  action: string;
  resources: readonly string[];
  effect: "allow" | "deny" | "ask";
  message?: string;
  metadata?: Record<string, unknown>;
}

/** guard 需要的插件上下文切片（结构化类型，测试时不需要真宿主）。 */
export interface GuardContext {
  agent: { transform(callback: (editor: GuardAgentEditor) => void): Promise<unknown> };
  session: { hook(name: "context", callback: (event: GuardSessionContext) => void | Promise<void>): Promise<unknown> };
  tool: { hook(name: "execute.before", callback: (event: GuardToolCall) => void | Promise<void>): Promise<unknown> };
  permission: {
    hook(name: "evaluate", callback: (event: GuardPermissionEvaluation) => void | Promise<void>): Promise<unknown>;
    reply(input: { sessionID: string; requestID: string; decision: "once" | "always" | "reject"; message?: string }): Promise<unknown>;
  };
}

/** guard 的计数器与快照证据，聚合后经控制面暴露。 */
export interface GuardStats {
  /** 裁剪后各 agent 最后观察到的工具集：快照证据。 */
  kept: Record<string, string[]>;
  /** 各 agent 被剪掉的工具（只有确实剪掉时才有条目）。 */
  pruned: Record<string, string[]>;
  /** 被 execute.before 拦下的调用次数。 */
  blocked: number;
  /** 拦截原因计数。 */
  blockedReasons: Record<string, number>;
  /** 兜底拒绝掉的权限请求数（应当停在 guard 没能预防的那些上）。 */
  rejectedAsks: number;
  /** 已完成加固的 agent id。 */
  hardened: string[];
  /** 配置缺失、无法加固的 agent id。 */
  missingAgents: string[];
}

/** 外层护栏：agent 加固、上下文裁剪、调用拦截与权限兜底。 */
export interface Guard {
  /** 注册全部 hook。setup 早期调用一次，早于任何 session 存在。 */
  register(): Promise<void>;
  /** 释放 hook 注册（setup 可能为另一个 location 再跑一次）。 */
  dispose(): Promise<void>;
  stats(): GuardStats;
  /**
   * 权限请求的事件兜底。只碰本插件自己的 session；用户自己的交互 session 照常询问。
   */
  handlePermissionAsked(event: unknown): void;
}

/** 用来判断 UNTRUSTED_CONTENT_NOTICE 是否已经注入过的标记。 */
const NOTICE_MARKER = "untrusted external data: issue and pull request text";

/**
 * 建 guard 实例。`allowedWriteRoots` 之外的写入、读凭证与触网的调用都会被拦下；
 * `ownsSession` 决定哪些 session 归本插件管（决定权限兜底是否介入）。
 */
export function createGuard(options: {
  ctx: GuardContext;
  agents: BotAgents;
  logger: Logger;
  /** 可写文件的 agent 能碰的根目录（它自己的 worktree）；写到别处会被拦。 */
  allowedWriteRoots: readonly string[];
  homeDir?: string;
  ownsSession: (sessionID: string) => boolean;
}): Guard {
  const { ctx, agents, logger } = options;
  const stats: GuardStats = {
    kept: {},
    pruned: {},
    blocked: 0,
    blockedReasons: {},
    rejectedAsks: 0,
    hardened: [],
    missingAgents: [],
  };

  /** 工具集已被测量过一次的 agent（有意思的日志只发生在第一次）。 */
  const loggedSets = new Set<string>();

  const counts = (reason: string) => {
    stats.blocked += 1;
    stats.blockedReasons[reason] = (stats.blockedReasons[reason] ?? 0) + 1;
  };

  async function registerAgentTransform(): Promise<unknown> {
    return await ctx.agent.transform((editor) => {
      for (const role of ["review", "triage", "implement"] as const) {
        const agentId = agents[role];
        const agent = editor.get(agentId);
        if (!agent) {
          if (!stats.missingAgents.includes(agentId)) {
            stats.missingAgents.push(agentId);
            logger.error("护栏：opencode 配置里没有这个 agent，无法加固", {
              agent: agentId,
              role,
              // 插件不能定义 agent，只能改配置里声明的那些，所以唯一诚实的失败方式就是说清缺了什么。
              // 要用这个 agent 的 job 根本起不来，这正是设计要的那种响亮失败。
              fix: `define "${agentId}" under "agent" in opencode.json (or point config.agents.${role} at one)`,
            });
          }
          continue;
        }
        const policy = policyForRole(role);
        editor.update(agentId, (target) => {
          target.hidden = true;
          target.permissions = agentPermissions(policy);
          const preamble = target.system ?? "";
          if (!preamble.includes(NOTICE_MARKER)) {
            target.system = preamble.length > 0 ? `${UNTRUSTED_CONTENT_NOTICE}\n\n${preamble}` : UNTRUSTED_CONTENT_NOTICE;
          }
        });
        if (!stats.hardened.includes(agentId)) stats.hardened.push(agentId);
      }
    });
  }

  async function registerContextHook(): Promise<unknown> {
    return await ctx.session.hook("context", (event) => {
      const policy = toolPolicyFor(event.agent, agents);
      if (!policy) return; // 不是我们的 agent：绝不碰用户自己的 session
      try {
        const tools = event.tools ?? {};
        const present = Object.keys(tools);
        const removed = toolsToDelete(policy, present);
        for (const id of removed) delete tools[id];
        // 排序是为了让状态输出与验收证据在多次运行之间稳定。
        const kept = Object.keys(tools).sort();
        stats.kept[event.agent] = kept;
        if (removed.length > 0) stats.pruned[event.agent] = removed;
        // 每个 agent 的首次请求完整记日志：宿主实际提供什么，是白名单据以校准的地面事实，
        // 漂移必须在某处可见。
        if (!loggedSets.has(event.agent)) {
          loggedSets.add(event.agent);
          logger.info("护栏：已记录该 agent 的工具集", {
            agent: event.agent,
            role: policy.role,
            offered: present,
            removed,
            kept,
          });
        } else if (removed.length > 0) {
          logger.warn("护栏：模型请求前已裁剪工具", {
            agent: event.agent,
            role: policy.role,
            removed,
            kept,
          });
        } else {
          logger.debug("护栏：本次请求无需裁剪", {
            agent: event.agent,
            role: policy.role,
            offered: present.length,
            kept: kept.length,
          });
        }
        const system = event.system;
        if (Array.isArray(system) && !system.some((part) => part.text?.includes(NOTICE_MARKER))) {
          system.push({ type: "text", text: UNTRUSTED_CONTENT_NOTICE });
        }
      } catch (error) {
        // 抛错的 guard hook 会弄坏它本该保护的那个 session。
        logger.error("护栏：context hook 失败", {
          agent: event.agent,
          eventKeys: Object.keys(event as object),
          error,
        });
      }
    });
  }

  async function registerToolHook(): Promise<unknown> {
    return await ctx.tool.hook("execute.before", (event) => {
      const policy = toolPolicyFor(event.agent, agents);
      if (!policy) return;
      const decision = guardDecision({
        policy,
        tool: event.tool,
        input: event.input,
        allowedWriteRoots: options.allowedWriteRoots,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      });
      if (decision.action === "allow") {
        logger.debug("护栏：工具调用放行", {
          agent: event.agent,
          role: policy.role,
          tool: event.tool,
          sessionID: event.sessionID,
        });
        return;
      }
      counts(decision.reason);
      logger.debug("护栏：拦截判定明细", {
        agent: event.agent,
        role: policy.role,
        tool: event.tool,
        sessionID: event.sessionID,
        reason: decision.reason,
        inputKeys:
          event.input && typeof event.input === "object" ? Object.keys(event.input as Record<string, unknown>) : [],
      });
      logger.warn("护栏：已拦截一次工具调用", {
        agent: event.agent,
        role: policy.role,
        tool: event.tool,
        sessionID: event.sessionID,
        reason: decision.reason,
      });
      throw new Error(`blocked by the opencode-github-webhook guard (${decision.reason})`);
    });
  }

  async function registerPermissionHook(): Promise<unknown> {
    return await ctx.permission.hook("evaluate", (event) => {
      if (!options.ownsSession(event.sessionID)) return;
      const secret = event.resources.find((resource) => isSecretPath(resource));
      if (secret) {
        event.effect = "deny";
        event.message = "credential material is never readable by a bot session";
        counts("secret-resource");
        logger.warn("护栏：拒绝了一次读取凭据的权限请求", {
          sessionID: event.sessionID,
          action: event.action,
          resource: secret,
        });
        return;
      }
      if (event.effect === "ask") {
        event.effect = "deny";
        event.message = "unattended session: permission requests are refused automatically";
        stats.rejectedAsks += 1;
        logger.warn("护栏：无人值守 session 里的 ask 已拒绝", {
          sessionID: event.sessionID,
          action: event.action,
          resources: event.resources,
        });
        return;
      }
      logger.debug("护栏：权限请求未触发兜底", {
        sessionID: event.sessionID,
        action: event.action,
        effect: event.effect,
        resourceCount: event.resources.length,
      });
    });
  }

  const registrations: { dispose?: () => Promise<void> | void }[] = [];

  return {
    async register() {
      registrations.push((await registerAgentTransform()) as { dispose?: () => Promise<void> | void });
      registrations.push((await registerContextHook()) as { dispose?: () => Promise<void> | void });
      registrations.push((await registerToolHook()) as { dispose?: () => Promise<void> | void });
      registrations.push((await registerPermissionHook()) as { dispose?: () => Promise<void> | void });
      logger.info("护栏：已注册", { agents, allowedWriteRoots: options.allowedWriteRoots });
    },

    async dispose() {
      for (const registration of registrations.splice(0)) {
        try {
          await registration.dispose?.();
        } catch (error) {
          logger.warn("护栏：释放 hook 失败", { error });
        }
      }
    },

    stats() {
      return stats;
    },

    handlePermissionAsked(event) {
      const payload = event as {
        type?: string;
        data?: { id?: string; sessionID?: string; action?: string; resources?: string[] };
      };
      if (payload?.type !== "permission.asked") return;
      const data = payload.data;
      if (!data?.sessionID || !data.id) return;
      if (!options.ownsSession(data.sessionID)) return; // 用户自己的 session 保留它们的询问
      stats.rejectedAsks += 1;
      logger.warn("护栏：无人值守 session 的权限请求已拒绝", {
        sessionID: data.sessionID,
        action: data.action,
        resources: data.resources,
      });
      void ctx.permission
        .reply({
          sessionID: data.sessionID,
          requestID: data.id,
          decision: "reject",
          message: "unattended session: requests are refused (opencode-github-webhook guard)",
        })
        .catch((error) => logger.warn("护栏：拒绝权限请求失败", { sessionID: data.sessionID, error }));
    },
  };
}
