import type { Guard, GuardStats } from "./guard.ts";
import { processState } from "./process-state.ts";

/**
 * 每个 guard hook 都属于一个 location（opencode 按 location 加载插件实例，并在那里求值它的
 * hook），所以一个在多个目录里跑 session 的进程会有多个 guard。这个注册表把它们聚合起来给
 * 控制面用，而控制面是按进程的。
 *
 * 它只诚实回答一个问题："这个 daemon 里 guard 现在是什么状态？"
 */
/** 登记某个目录的 guard：该目录的权限询问由它应答。 */
export function registerGuard(directory: string, guard: Guard): void {
  processState().guards.set(directory, guard);
}

/** 注销该目录的 guard（setup 返回的 cleanup 里调用）。 */
export function unregisterGuard(directory: string): void {
  processState().guards.delete(directory);
}

/** 已登记 guard 的目录列表，供控制面展示。 */
export function guardLocations(): string[] {
  return [...processState().guards.keys()];
}

/** 目录对应的 guard；用来在正确的 location 里应答权限请求。 */
export function guardFor(directory: string | undefined): Guard | undefined {
  if (!directory) return undefined;
  return processState().guards.get(directory);
}

function emptyStats(): GuardStats {
  return { kept: {}, pruned: {}, blocked: 0, blockedReasons: {}, rejectedAsks: 0, hardened: [], missingAgents: [] };
}

/** 累加各 guard 的计数，并合并按 agent 记录的映射。 */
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

/** 测试接缝：忘掉所有已登记的 guard。 */
export function resetGuardRegistry(): void {
  processState().guards.clear();
}
