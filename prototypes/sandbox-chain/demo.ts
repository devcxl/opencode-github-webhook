/**
 * 可执行演示：真实 Docker 双容器沙箱链路。
 * 独立浅克隆 → prepare(白名单代理装依赖) → 销毁 → agent(--network none + UDS modelProxy + UDS 控制桥)
 * → 宿主经 @opencode/client 驱动容器内 opencode 完成一次只读会话。
 */
import { dockerAvailable, ensureSandboxImage, runSandboxChain } from "./sandbox.ts";

if (!(await dockerAvailable())) {
  console.error("[demo] docker not available");
  process.exit(1);
}

const image = await ensureSandboxImage();
console.log(`[image] name=${image.name} built=${image.built} buildMs=${image.buildMs}`);

const prepareMode = process.env.GHW_PREPARE_MODE === "uds" ? "uds" : "bridge";
console.log(`[demo] prepareMode=${prepareMode}`);

const result = await runSandboxChain({
  image: image.name,
  prepareMode,
  log: (scope, line) => console.log(`[${scope}] ${line}`),
});

console.log("\n== 结果摘要 ==");
console.log(
  JSON.stringify(
    {
      timings: result.timings,
      clone: {
        shallow: result.clone.shallow,
        independentGitDir: result.clone.independentGitDir,
        preparedArtifactsVisible: result.clone.preparedArtifactsVisible,
        baseSha: result.clone.baseSha.slice(0, 12),
      },
      prepare: {
        mode: result.prepare.mode,
        exitCode: result.prepare.exitCode,
        removedBeforeAgent: result.prepare.removedBeforeAgent,
        installSeen: result.prepare.installSeen,
        markers: result.prepare.markers,
        allowedProxyObserved: result.prepare.allowedProxyObserved,
        deniedProxyObserved: result.prepare.deniedProxyObserved,
      },
      agent: {
        containerId: result.agent.containerId.slice(0, 12),
        networkMode: result.agent.networkMode,
        uid: result.agent.securityChecks.uid,
        home: result.agent.securityChecks.home,
        dockerSocketAbsent: result.agent.securityChecks.dockerSocketAbsent,
        secretPathsAbsent: result.agent.securityChecks.secretPathsAbsent,
        hostHomeMounted: result.agent.securityChecks.hostHomeMounted,
        dns: result.agent.securityChecks.dns,
        tcpPublic: result.agent.securityChecks.tcpPublic,
        tcpHostGateway: result.agent.securityChecks.tcpHostGateway,
        defaultRouteCount: result.agent.securityChecks.defaultRouteCount,
        interfaces: result.agent.securityChecks.interfaces,
        workspace: result.agent.securityChecks.workspace,
      },
      opencode: {
        serverInfo: result.opencode.serverInfo,
        sessionId: result.opencode.sessionId,
        outcome: result.opencode.outcome,
        messageTypes: result.opencode.messageTypes,
        assistantContentTypes: result.opencode.assistantContentTypes,
        assistantTextPreview: result.opencode.assistantText.slice(0, 120),
        sessionTokens: result.opencode.sessionTokens,
        mockRequests: result.opencode.mockRequests,
      },
      modelProxy: {
        socketPath: result.modelProxy.socketPath,
        requests: result.modelProxy.requests,
        usageEvents: result.modelProxy.usageEvents,
        job: {
          tokens: result.modelProxy.job.tokens,
          inputTokens: result.modelProxy.job.inputTokens,
          outputTokens: result.modelProxy.job.outputTokens,
          usd: Number(result.modelProxy.job.usd.toFixed(8)),
          estimated: result.modelProxy.job.estimated,
        },
      },
      cleanup: result.cleanup,
    },
    null,
    2,
  ),
);
