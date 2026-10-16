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
 * The outermost guardrail layer (design §8.2): what the three bot agents may see and do.
 *
 * Three places, all of them decided by the pure table in `core/policy/tools.ts`:
 * 1. `agent.transform` — hides the agents and gives them their permissions and system preamble;
 * 2. the session `context` hook — prunes the tool set *before the model request* and states that
 *    everything it reads is untrusted data;
 * 3. the tool `execute.before` hook and the permission `evaluate` hook — block a call that would
 *    read credentials, reach the network or write outside the worktree.
 *
 * A permission ask that still happens (any path we did not foresee) is rejected: an unattended
 * session must never wait for an answer that nobody will give (M2 finding).
 */

interface GuardAgent {
  hidden?: boolean;
  system?: string;
  permissions?: unknown;
}

export interface GuardAgentEditor {
  get(id: string): GuardAgent | undefined;
  update(id: string, update: (agent: GuardAgent) => void): void;
}

export interface GuardSessionContext {
  agent: string;
  system: { type: "text"; text: string }[];
  tools: Record<string, unknown>;
}

export interface GuardToolCall {
  tool: string;
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  input: unknown;
}

export interface GuardPermissionEvaluation {
  sessionID: string;
  agent?: string;
  action: string;
  resources: readonly string[];
  effect: "allow" | "deny" | "ask";
  message?: string;
  metadata?: Record<string, unknown>;
}

/** The slice of the plugin context the guard needs (structural, so tests need no host). */
export interface GuardContext {
  agent: { transform(callback: (editor: GuardAgentEditor) => void): Promise<unknown> };
  session: { hook(name: "context", callback: (event: GuardSessionContext) => void | Promise<void>): Promise<unknown> };
  tool: { hook(name: "execute.before", callback: (event: GuardToolCall) => void | Promise<void>): Promise<unknown> };
  permission: {
    hook(name: "evaluate", callback: (event: GuardPermissionEvaluation) => void | Promise<void>): Promise<unknown>;
    reply(input: { sessionID: string; requestID: string; decision: "once" | "always" | "reject"; message?: string }): Promise<unknown>;
  };
}

export interface GuardStats {
  /** Last observed tool set per agent, after pruning: the snapshot evidence. */
  kept: Record<string, string[]>;
  pruned: Record<string, string[]>;
  blocked: number;
  blockedReasons: Record<string, number>;
  /** Permission requests the fallback rejected (should stay at whatever the guard could not prevent). */
  rejectedAsks: number;
  hardened: string[];
  missingAgents: string[];
}

export interface Guard {
  /** Registers every hook. Called once, early in setup, before any session can exist. */
  register(): Promise<void>;
  /** Releases the hook registrations (setup can run again for another location). */
  dispose(): Promise<void>;
  stats(): GuardStats;
  /**
   * Event fallback for permission requests. Only this plugin's own sessions are touched; the
   * user's interactive sessions keep asking as usual.
   */
  handlePermissionAsked(event: unknown): void;
}

const NOTICE_MARKER = "untrusted external data: issue and pull request text";

export function createGuard(options: {
  ctx: GuardContext;
  agents: BotAgents;
  logger: Logger;
  /** Roots a file-writing agent may touch (its worktree); writes elsewhere are blocked. */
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

  /** Agents whose tool set has been measured once (the interesting log happens on the first). */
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
            logger.error("guard cannot harden an agent that is not in the opencode config", {
              agent: agentId,
              role,
              // A plugin cannot define agents, only edit the ones the config declares, so the only
              // honest failure is to say exactly what is missing. Jobs that would use this agent
              // cannot start at all, which is the loud failure the design asks for.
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
      if (!policy) return; // not one of ours: never touch the user's own sessions
      try {
        const tools = event.tools ?? {};
        const present = Object.keys(tools);
        const removed = toolsToDelete(policy, present);
        for (const id of removed) delete tools[id];
        // Sorted so the status output and the acceptance evidence are stable between runs.
        const kept = Object.keys(tools).sort();
        stats.kept[event.agent] = kept;
        if (removed.length > 0) stats.pruned[event.agent] = removed;
        // The first request per agent is logged in full: what the host actually offers is the
        // ground truth the whitelist is measured against, and drift has to be visible somewhere.
        if (!loggedSets.has(event.agent)) {
          loggedSets.add(event.agent);
          logger.info("guard measured the tool set of this agent", {
            agent: event.agent,
            role: policy.role,
            offered: present,
            removed,
            kept,
          });
        } else if (removed.length > 0) {
          logger.warn("guard pruned tools before the model request", {
            agent: event.agent,
            role: policy.role,
            removed,
            kept,
          });
        }
        const system = event.system;
        if (Array.isArray(system) && !system.some((part) => part.text?.includes(NOTICE_MARKER))) {
          system.push({ type: "text", text: UNTRUSTED_CONTENT_NOTICE });
        }
      } catch (error) {
        // A guard hook that throws would break the very session it is supposed to protect.
        logger.error("guard context hook failed", {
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
      if (decision.action === "allow") return;
      counts(decision.reason);
      logger.warn("guard blocked a tool call", {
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
        logger.warn("guard denied a permission request for credential material", {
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
        logger.warn("guard refused an ask in an unattended session", {
          sessionID: event.sessionID,
          action: event.action,
          resources: event.resources,
        });
      }
    });
  }

  const registrations: { dispose?: () => Promise<void> | void }[] = [];

  return {
    async register() {
      registrations.push((await registerAgentTransform()) as { dispose?: () => Promise<void> | void });
      registrations.push((await registerContextHook()) as { dispose?: () => Promise<void> | void });
      registrations.push((await registerToolHook()) as { dispose?: () => Promise<void> | void });
      registrations.push((await registerPermissionHook()) as { dispose?: () => Promise<void> | void });
      logger.info("guard registered", { agents, allowedWriteRoots: options.allowedWriteRoots });
    },

    async dispose() {
      for (const registration of registrations.splice(0)) {
        try {
          await registration.dispose?.();
        } catch (error) {
          logger.warn("failed to dispose a guard hook", { error });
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
      if (!options.ownsSession(data.sessionID)) return; // the user's own sessions keep their prompt
      stats.rejectedAsks += 1;
      logger.warn("guard rejected a permission request in an unattended session", {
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
        .catch((error) => logger.warn("failed to reject a permission request", { sessionID: data.sessionID, error }));
    },
  };
}
