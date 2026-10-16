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
