/**
 * 可执行演示：在真实 Docker 沙箱内探测 opencode 2.6.4 + @opencode/client 2.0.30 的
 * event/agent/model/cost/wait/interrupt/permissions/provider 目录行为。
 *
 * 默认心跳观察 3s；GHW_PROBE_HEARTBEAT_MS=16000 可观察 15s 周期心跳。
 */
import { dockerAvailable } from "./sandbox.ts";
import { runSdkProbe } from "./sdk-probe.ts";

if (!(await dockerAvailable())) {
  console.error("[probe] docker not available");
  process.exit(1);
}
const heartbeatMs = Number(process.env.GHW_PROBE_HEARTBEAT_MS ?? 3_000);
const result = await runSdkProbe({
  heartbeatMs,
  log: (scope, line) => console.log(`[${scope}] ${line}`),
});

const summary = {
  timings: result.timings,
  providerProbe: {
    catalog: (result.providerProbe as any).catalog,
    providerIds: (result.providerProbe as any).rawProviderList.bodyPreview,
    providerGetStatus: (result.providerProbe as any).rawProviderGet.status,
    modelListLength: (result.providerProbe as any).rawModelList.dataLength,
  },
  agents: result.agents,
  events: {
    total: (result.events as any).total,
    activityCount: (result.events as any).activityCount,
    types: (result.events as any).types,
    sampleKeys: Object.fromEntries(
      Object.entries((result.events as any).samples as Record<string, any>).map(([type, sample]) => [
        type,
        Object.keys(sample),
      ]),
    ),
  },
  readSession: {
    outcome: (result.readSession as any).outcome,
    cost: (result.readSession as any).cost,
    tokens: (result.readSession as any).tokens,
    assistantText: (result.readSession as any).assistantText,
    sdkStats: (result.readSession as any).sdkStats,
  },
  waitProbe: result.waitProbe,
  interruptProbe: {
    interruptResult: (result.interruptProbe as any).interruptResult,
    outcome: (result.interruptProbe as any).outcome,
    assistantText: (result.interruptProbe as any).assistantText,
    tokens: (result.interruptProbe as any).tokens,
    upstreamAbortObserved: (result.interruptProbe as any).upstreamAbortObserved,
    slowRequests: (result.interruptProbe as any).slowRequests,
  },
  permissionProbe: Object.fromEntries(
    Object.entries(result.permissionProbe as Record<string, any>).map(([name, value]) => [
      name,
      {
        outcome: value.outcome,
        fileExists: value.fileExists,
        assistantText: String(value.assistantText ?? "").slice(0, 160),
        permissionsFromCreate: value.permissionsFromCreate,
        permissionsFromFinal: value.permissionsFromFinal,
      },
    ]),
  ),
  heartbeatProbe: result.heartbeatProbe,
  reconnectProbe: result.reconnectProbe,
  cleanup: result.cleanup,
};
console.log("\n== SDK probe 结果摘要 ==");
console.log(JSON.stringify(summary, null, 2));
