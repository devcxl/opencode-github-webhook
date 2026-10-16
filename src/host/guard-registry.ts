import type { Guard, GuardStats } from "./guard.ts";
import { processState } from "./process-state.ts";

/**
 * Every guard hook belongs to one location (opencode loads a plugin instance per location and
 * evaluates its hooks there), so a process running sessions in several directories has several
 * guards. This registry aggregates them for the control plane, which is per process.
 *
 * It answers one question honestly: "what is the guard doing anywhere in this daemon?"
 */
export function registerGuard(directory: string, guard: Guard): void {
  processState().guards.set(directory, guard);
}

export function unregisterGuard(directory: string): void {
  processState().guards.delete(directory);
}

export function guardLocations(): string[] {
  return [...processState().guards.keys()];
}

/** The guard owning a directory, used to answer permission requests in the right location. */
export function guardFor(directory: string | undefined): Guard | undefined {
  if (!directory) return undefined;
  return processState().guards.get(directory);
}

function emptyStats(): GuardStats {
  return { kept: {}, pruned: {}, blocked: 0, blockedReasons: {}, rejectedAsks: 0, hardened: [], missingAgents: [] };
}

/** Sums the counters and merges the per-agent maps of every registered guard. */
export function guardSnapshot(): GuardStats {
  const total = emptyStats();
  for (const guard of processState().guards.values()) {
    const stats = guard.stats();
    total.blocked += stats.blocked;
    total.rejectedAsks += stats.rejectedAsks;
    for (const [reason, count] of Object.entries(stats.blockedReasons)) {
      total.blockedReasons[reason] = (total.blockedReasons[reason] ?? 0) + count;
    }
    for (const [agent, tools] of Object.entries(stats.kept)) total.kept[agent] = tools;
    for (const [agent, tools] of Object.entries(stats.pruned)) total.pruned[agent] = tools;
    for (const agent of stats.hardened) if (!total.hardened.includes(agent)) total.hardened.push(agent);
    for (const agent of stats.missingAgents) if (!total.missingAgents.includes(agent)) total.missingAgents.push(agent);
  }
  return total;
}

/** Test seam: forget every registered guard. */
export function resetGuardRegistry(): void {
  processState().guards.clear();
}
