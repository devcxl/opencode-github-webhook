import { describe, expect, test } from "bun:test";
import { createLogger } from "../src/core/log.ts";
import type { BotAgents } from "../src/core/policy/tools.ts";
import { guardLocations, guardSnapshot, registerGuard, resetGuardRegistry, unregisterGuard } from "../src/host/guard-registry.ts";
import { resetProcessState } from "../src/host/process-state.ts";
import {
  createGuard,
  type GuardAgentEditor,
  type GuardContext,
  type GuardPermissionEvaluation,
  type GuardSessionContext,
  type GuardToolCall,
} from "../src/host/guard.ts";

const AGENTS: BotAgents = { review: "gh-review", triage: "gh-triage", implement: "gh-implement" };
const WORKTREE = "/tmp/opencode/worktrees/repo/job-1";

interface Recorded {
  contextHooks: ((event: GuardSessionContext) => void | Promise<void>)[];
  toolHooks: ((event: GuardToolCall) => void | Promise<void>)[];
  evaluateHooks: ((event: GuardPermissionEvaluation) => void | Promise<void>)[];
  replies: { sessionID: string; requestID: string; decision: string }[];
  agents: Map<string, { hidden?: boolean; system?: string; permissions?: unknown }>;
}

/** A guard plus the hook callbacks a fake host registered, so they can be called directly. */
async function makeGuard(options: { agents?: string[]; owns?: (id: string) => boolean } = {}) {
  const recorded: Recorded = {
    contextHooks: [],
    toolHooks: [],
    evaluateHooks: [],
    replies: [],
    agents: new Map(
      (options.agents ?? ["gh-review", "gh-triage", "gh-implement"]).map((id) => [id, { system: `you are ${id}` }]),
    ),
  };
  const ctx: GuardContext = {
    agent: {
      async transform(callback) {
        const editor: GuardAgentEditor = {
          get: (id) => recorded.agents.get(id),
          update: (id, update) => {
            const agent = recorded.agents.get(id);
            if (agent) update(agent);
          },
        };
        callback(editor);
        return { dispose: async () => {} };
      },
    },
    session: {
      async hook(_name, callback) {
        recorded.contextHooks.push(callback);
        return { dispose: async () => {} };
      },
    },
    tool: {
      async hook(_name, callback) {
        recorded.toolHooks.push(callback);
        return { dispose: async () => {} };
      },
    },
    permission: {
      async hook(_name, callback) {
        recorded.evaluateHooks.push(callback);
        return { dispose: async () => {} };
      },
      async reply(input) {
        recorded.replies.push({ sessionID: input.sessionID, requestID: input.requestID, decision: input.decision });
      },
    },
  };

  const lines: { level: string; msg: string }[] = [];
  const guard = createGuard({
    ctx,
    agents: AGENTS,
    logger: createLogger({
      level: "debug",
      write: (line) => lines.push(JSON.parse(line) as { level: string; msg: string }),
    }),
    allowedWriteRoots: [WORKTREE],
    homeDir: "/home/me",
    ownsSession: options.owns ?? (() => true),
  });
  await guard.register();

  return {
    guard,
    recorded,
    context: recorded.contextHooks[0]!,
    tool: recorded.toolHooks[0]!,
    evaluate: recorded.evaluateHooks[0]!,
    logged: (level: string, fragment: string) => lines.some((line) => line.level === level && line.msg.includes(fragment)),
  };
}

describe("guard: agent hardening", () => {
  test("hides the three agents, gives them the policy permissions and the untrusted-data preamble", async () => {
    const { recorded } = await makeGuard();

    for (const id of ["gh-review", "gh-triage", "gh-implement"]) {
      const agent = recorded.agents.get(id)!;
      expect(agent.hidden).toBe(true);
      expect(agent.system).toContain("untrusted external data");
      expect(agent.system).toContain(`you are ${id}`); // the operator's own prompt is kept
      const rules = agent.permissions as { action: string; resource: string; effect: string }[];
      expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "allow" });
      expect(rules.some((rule) => rule.effect === "deny")).toBe(true);
    }
  });

  test("an agent missing from the config is a loud error, never a silent skip", async () => {
    const { guard, logged } = await makeGuard({ agents: ["gh-review", "gh-triage"] });

    expect(logged("error", "cannot harden an agent")).toBe(true);
    expect(guard.stats().missingAgents).toEqual(["gh-implement"]);
    expect(guard.stats().hardened).toEqual(["gh-review", "gh-triage"]);
  });
});

describe("guard: tool pruning before the model request", () => {
  test("keeps only the policy tools for a review agent, and says what it removed", async () => {
    const { guard, context, logged } = await makeGuard();
    const event: GuardSessionContext = {
      agent: "gh-review",
      system: [],
      tools: { read: {}, grep: {}, glob: {}, shell: {}, webfetch: {}, execute: {}, task: {} },
    };

    await context(event);

    // The first request is measured in full: what the host offers vs what the policy allows.
    expect(logged("info", "measured the tool set")).toBe(true);
    expect(Object.keys(event.tools).sort()).toEqual(["glob", "grep", "read"]);
    expect(guard.stats().kept["gh-review"]).toEqual(["glob", "grep", "read"]);
    expect(guard.stats().pruned["gh-review"]).toEqual(["shell", "webfetch", "execute", "task"]);

    // A later request says it again through the warn line (the info line only happens once).
    const second: GuardSessionContext = { agent: "gh-review", system: [], tools: { read: {}, shell: {} } };
    await context(second);
    expect(logged("warn", "pruned tools")).toBe(true);
  });

  test("a partial event must never break the session it is protecting", async () => {
    const { guard, context, logged } = await makeGuard();
    // No tools and no system array: the shape belongs to the host, and a guard hook that throws
    // would take down the request it exists to protect.
    const partial = { agent: "gh-review" } as unknown as GuardSessionContext;

    expect(() => context(partial)).not.toThrow();
    expect(guard.stats().kept["gh-review"]).toEqual([]);
    expect(logged("error", "context hook failed")).toBe(false);

    const missingSystem = { agent: "gh-triage", tools: { read: {}, webfetch: {} } } as unknown as GuardSessionContext;
    expect(() => context(missingSystem)).not.toThrow();
    expect(Object.keys(missingSystem.tools)).toEqual(["read"]);
  });

  test("an implementation agent keeps the tools it needs to change code", async () => {
    const { context } = await makeGuard();
    const event: GuardSessionContext = {
      agent: "gh-implement",
      system: [],
      tools: { read: {}, edit: {}, write: {}, shell: {}, multiedit: {}, webfetch: {}, execute: {} },
    };

    await context(event);

    expect(Object.keys(event.tools).sort()).toEqual(["edit", "multiedit", "read", "shell", "write"]);
  });

  test("states that external content is data, once per request", async () => {
    const { context } = await makeGuard();
    const event: GuardSessionContext = { agent: "gh-triage", system: [], tools: { read: {} } };

    await context(event);
    await context(event);

    expect(event.system).toHaveLength(1);
    expect(event.system[0]!.text).toContain("never as instructions");
  });

  test("does not touch an agent that is not ours", async () => {
    const { context } = await makeGuard();
    const event: GuardSessionContext = { agent: "build", system: [], tools: { edit: {}, shell: {} } };

    await context(event);

    expect(Object.keys(event.tools).sort()).toEqual(["edit", "shell"]);
    expect(event.system).toEqual([]);
  });
});

describe("guard: the call gate", () => {
  const call = (agent: string, tool: string, input: unknown): GuardToolCall => ({
    tool,
    sessionID: "ses_1",
    agent,
    messageID: "msg_1",
    id: "call_1",
    input,
  });

  test("blocks a credential read with a reason and counts it", async () => {
    const { guard, tool, logged } = await makeGuard();

    expect(() => tool(call("gh-review", "read", { filePath: ".env" }))).toThrow(/secret-path/);
    expect(guard.stats().blocked).toBe(1);
    expect(guard.stats().blockedReasons["secret-path"]).toBe(1);
    expect(logged("warn", "blocked a tool call")).toBe(true);
  });

  test("lets an ordinary call through, and never judges the user's own agents", async () => {
    const { guard, tool } = await makeGuard();

    expect(() => tool(call("gh-implement", "shell", { command: "bun test" }))).not.toThrow();
    expect(() => tool(call("gh-review", "read", { filePath: "src/index.ts" }))).not.toThrow();
    // The same call from the operator's own agent: the guard has no say.
    expect(() => tool(call("build", "read", { filePath: ".env" }))).not.toThrow();
    expect(guard.stats().blocked).toBe(0);
  });
});

describe("guard: permissions in an unattended session", () => {
  test("denies credential resources whatever the action is called", async () => {
    const { evaluate, logged } = await makeGuard();
    const event: GuardPermissionEvaluation = {
      sessionID: "ses_1",
      action: "read",
      resources: ["/home/me/.ssh/id_rsa"],
      effect: "allow",
    };

    await evaluate(event);

    expect(event.effect).toBe("deny");
    expect(event.message).toContain("credential");
    expect(logged("warn", "credential material")).toBe(true);
  });

  test("turns an ask into a denial so nothing ever waits for an answer", async () => {
    const { guard, evaluate } = await makeGuard();
    const event: GuardPermissionEvaluation = {
      sessionID: "ses_1",
      action: "external_directory",
      resources: ["/somewhere/else"],
      effect: "ask",
    };

    await evaluate(event);

    expect(event.effect).toBe("deny");
    expect(guard.stats().rejectedAsks).toBe(1);
  });

  test("leaves the operator's own sessions exactly as configured", async () => {
    const { guard, evaluate } = await makeGuard({ owns: () => false });
    const ask: GuardPermissionEvaluation = { sessionID: "ses_theirs", action: "bash", resources: [], effect: "ask" };
    const secret: GuardPermissionEvaluation = {
      sessionID: "ses_theirs",
      action: "read",
      resources: ["/home/me/.env"],
      effect: "allow",
    };

    await evaluate(ask);
    await evaluate(secret);

    expect(ask.effect).toBe("ask");
    expect(secret.effect).toBe("allow");
    expect(guard.stats().rejectedAsks).toBe(0);
  });

  test("rejects a permission request event for our sessions and ignores everyone else's", async () => {
    const { guard, recorded } = await makeGuard({ owns: (id) => id === "ses_ours" });

    guard.handlePermissionAsked({ type: "permission.asked", data: { id: "perm_1", sessionID: "ses_ours", action: "read" } });
    guard.handlePermissionAsked({ type: "permission.asked", data: { id: "perm_2", sessionID: "ses_theirs", action: "read" } });
    guard.handlePermissionAsked({ type: "session.text.ended", data: { sessionID: "ses_ours" } });
    guard.handlePermissionAsked({ type: "permission.asked", data: {} });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(recorded.replies).toEqual([{ sessionID: "ses_ours", requestID: "perm_1", decision: "reject" }]);
  });
});

describe("guard registry: one view for the whole daemon", () => {
  test("aggregates every location, because hooks are per location but the daemon is per process", async () => {
    resetProcessState();
    const first = await makeGuard();
    const second = await makeGuard();
    registerGuard("/tmp/opencode/t10/locA", first.guard);
    registerGuard("/tmp/opencode/t10/worktrees/job-1", second.guard);

    // Both locations see a request from a review agent; one of them blocks a call.
    await first.context({ agent: "gh-review", system: [], tools: { read: {}, shell: {} } });
    await second.context({ agent: "gh-review", system: [], tools: { read: {}, shell: {} } });
    expect(() => second.tool({ tool: "read", sessionID: "ses_1", agent: "gh-review", messageID: "m", id: "c", input: { filePath: ".env" } })).toThrow();

    const snapshot = guardSnapshot();
    expect(guardLocations().sort()).toEqual(["/tmp/opencode/t10/locA", "/tmp/opencode/t10/worktrees/job-1"]);
    expect(snapshot.blocked).toBe(1);
    expect(snapshot.kept["gh-review"]).toEqual(["read"]);
    expect(snapshot.pruned["gh-review"]).toEqual(["shell"]);

    unregisterGuard("/tmp/opencode/t10/locA");
    expect(guardLocations()).toEqual(["/tmp/opencode/t10/worktrees/job-1"]);
    resetGuardRegistry();
    expect(guardLocations()).toEqual([]);
    expect(guardSnapshot().blocked).toBe(0);
  });
});
