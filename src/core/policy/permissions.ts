import type { PermissionRule } from "../session/runtime.ts";

/** Paths that must never be readable by an externally triggered agent (design §8.2 layer 1). */
export const SECRET_READ_PATTERNS: readonly string[] = [
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/id_rsa*",
  "**/.aws/**",
  "**/.ssh/**",
  "**/.config/gh/**",
  "**/.netrc",
  "**/*credentials*",
];

const READ_ONLY_DENIED_ACTIONS: readonly string[] = [
  "edit",
  "write",
  "patch",
  "bash",
  "webfetch",
  "todowrite",
  "task",
  "skill",
];

function denies(actions: readonly string[], patterns: readonly string[], effect: "deny" | "allow"): PermissionRule[] {
  const rules: PermissionRule[] = [];
  for (const action of actions) {
    for (const resource of patterns) rules.push({ action, resource, effect });
  }
  return rules;
}

const IMPLEMENT_ALLOWED_ACTIONS: readonly string[] = ["read", "grep", "glob", "list", "edit", "write", "bash"];

/**
 * Permissions for the agent that writes code: it may edit, write and run commands, but it still may
 * not read credentials, and it may not reach the network (the call-level block for egress commands
 * lives in the guard hook, see #10).
 */
export function implementPermissions(): PermissionRule[] {
  const allowed = new Set(IMPLEMENT_ALLOWED_ACTIONS);
  return [
    ...denies(["read", "grep", "glob", "list"], SECRET_READ_PATTERNS, "deny"),
    // Everything the agent is not explicitly allowed to use stays denied: an unattended session
    // must never land in an `ask`, because nobody is there to answer it (M2 finding).
    ...denies(
      ["edit", "write", "patch", "bash", "webfetch", "todowrite", "task", "skill"].filter(
        (action) => !allowed.has(action),
      ),
      ["*"],
      "deny",
    ),
  ];
}

/**
 * Session-scoped rules are evaluated after the agent's own rules and the last match wins
 * (docs/research §A7.1), so these act as the innermost belt for every bot session.
 */
export function readOnlyPermissions(): PermissionRule[] {
  return [
    ...denies(["read", "grep", "glob", "list"], SECRET_READ_PATTERNS, "deny"),
    ...denies(READ_ONLY_DENIED_ACTIONS, ["*"], "deny"),
  ];
}
