import { describe, expect, test } from "bun:test";
import { dockerAvailable } from "./sandbox.ts";
import { runSdkProbe } from "./sdk-probe.ts";

const dockerOk = await dockerAvailable();
const runDockerIntegration = dockerOk && process.env.GHW_SKIP_DOCKER_TESTS !== "1";

describe("opencode 2.6.4 SDK probe (real Docker)", () => {
  test.skipIf(!runDockerIntegration)(
    "event/agent/model/config/cost/wait/interrupt/permissions/provider catalog",
    async () => {
      const result = await runSdkProbe({ heartbeatMs: 3500, timeoutMs: 20_000 });
      const providerProbe = result.providerProbe as any;
      const events = result.events as any;
      const readSession = result.readSession as any;
      const waitProbe = result.waitProbe as any;
      const interruptProbe = result.interruptProbe as any;
      const permissions = result.permissionProbe as any;
      const heartbeat = result.heartbeatProbe as any;
      const reconnect = result.reconnectProbe as any;

      // provider/model 目录异步初始化：等到配置注入的 mock provider 出现后列表与 get 都应有数据
      expect(providerProbe.catalog.firstNonEmptyAfterReadyMs).not.toBeNull();
      expect(providerProbe.catalog.mockProviderReadyAfterReadyMs).not.toBeNull();
      expect(providerProbe.rawProviderList.dataLength).toBeGreaterThanOrEqual(2);
      expect(providerProbe.rawProviderList.bodyPreview).toContain('"id":"mock"');
      expect(providerProbe.rawProviderGet.status).toBe(200);
      expect(providerProbe.rawProviderGet.bodyPreview).toContain("127.0.0.1:11434");
      expect(providerProbe.rawModelList.modelIds).toContain("mock/mock-model");
      expect(providerProbe.sdkProviderList.data.some((p: any) => p.id === "mock")).toBe(true);
      expect(providerProbe.sdkProviderGet.data.id).toBe("mock");

      // 自定义 agent 注入与模型解析（hidden:false 才出现在 /api/agent 列表）
      expect(result.agents.rawAgentIds).toContain("gh-readonly");
      expect(result.agents.rawAgentIds).toContain("gh-edit-deny-only");
      expect(result.agents.rawAgentIds).toContain("gh-write-deny-only");
      expect((result.agents as any).ghReadonly.model).toEqual({ id: "mock-model", providerID: "mock" });

      // event.subscribe：首事件 server.connected；覆盖会话/文本/工具/usage/中断事件与字段
      expect(events.total).toBeGreaterThan(50);
      expect(events.activityCount).toBeGreaterThan(0);
      expect(events.types["server.connected"]).toBe(1);
      for (const type of [
        "session.created",
        "session.inbox.enqueued",
        "session.inbox.delivered",
        "session.execution.started",
        "session.execution.succeeded",
        "session.execution.interrupted",
        "session.step.started",
        "session.step.streamed",
        "session.step.ended",
        "session.text.started",
        "session.text.delta",
        "session.text.ended",
        "session.tool.input.started",
        "session.tool.input.ended",
        "session.tool.called",
        "session.tool.success",
        "session.tool.failed",
        "session.usage.updated",
        "session.permissions",
      ]) {
        expect(events.types[type]).toBeGreaterThanOrEqual(1);
      }
      expect(events.samples["server.connected"].data.stream).toBeTruthy();
      expect(events.samples["session.created"].durable.aggregateID).toMatch(/^ses_/);
      expect(events.samples["session.text.delta"].data).toMatchObject({
        delta: expect.any(String),
        sessionID: expect.any(String),
      });
      expect(events.samples["session.tool.called"].data).toMatchObject({
        id: "call_read_1",
        input: { path: "/workspace/README.md" },
      });
      expect(events.samples["session.usage.updated"].data).toMatchObject({
        cost: expect.any(Number),
        tokens: expect.any(Object),
      });

      // 只读会话：模型配置价格后 cost 非零；tokens 正确；session.stats 可用
      expect(readSession.outcome).toBe("succeeded");
      expect(readSession.assistantText).toContain("sdk-probe-fixture-66");
      expect(readSession.tokens).toEqual({
        input: 300,
        output: 30,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      });
      expect(readSession.cost).toBeCloseTo(0.000063, 10);
      expect(readSession.sdkStats.ok).toBe(true);
      expect(readSession.sdkStats.result.cost).toBeCloseTo(0.000063, 10);
      expect(readSession.sdkStats.result.tokens.input).toBe(300);
      expect(readSession.sdkStats.result.tools.totals.calls).toBe(1);
      const statsExperimental = readSession.rawStatsCandidates.find(
        (item: any) => item.path === "/api/experimental/session/stats",
      );
      expect(statsExperimental?.status).toBe(200);

      // wait 的正确路径是 POST /api/experimental/session/:id/wait；运行中阻塞，interrupt 后返回
      expect(waitProbe.sdkWaitDuringRunning.pendingBeforeInterrupt).toBe(true);
      expect(waitProbe.sdkWaitDuringRunning.settledAfterInterrupt).toBe(true);
      expect(waitProbe.sdkWaitDuringRunning.resolved).toEqual({ ok: true });
      expect(
        waitProbe.rawCandidates.find(
          (item: any) => item.method === "POST" && item.path.includes("/api/experimental/session/") && item.path.endsWith("/wait"),
        )?.status,
      ).toBe(204);
      expect(
        waitProbe.rawCandidates.find(
          (item: any) => item.method === "POST" && item.path.includes("/api/session/") && item.path.endsWith("/wait"),
        )?.status,
      ).toBe(404);

      // 运行中 interrupt：{interrupted:true}，outcome=interrupted，上游流被取消
      expect(interruptProbe.slowRequestStarted).toBe(true);
      expect(interruptProbe.interruptResult).toEqual({ interrupted: true });
      expect(interruptProbe.outcome).toBe("interrupted");
      expect(interruptProbe.assistantText).toContain("slow-start");
      expect(interruptProbe.upstreamAbortObserved).toBe(true);
      const slowRequest = (interruptProbe.slowRequests as any[]).find((r) => r.mode === "slow");
      expect(slowRequest.aborted).toBe(true);
      expect(slowRequest.completed).toBe(false);

      // 自定义 agent 与会话级 permissions 真实语义：
      // write 工具由 action="edit" 控制，不是 action="write"
      expect(permissions.agentRead.outcome).toBe("succeeded");
      expect(permissions.agentRead.assistantText).toContain("sdk-probe-fixture-66");
      expect(permissions.agentWriteDenied.fileExists).toBe(false);
      expect(permissions.agentShellDenied.fileExists).toBe(false);
      expect(permissions.agentEditDenyOnly.fileExists).toBe(false);
      expect(permissions.agentWriteDenyOnly.fileExists).toBe(true);
      expect(permissions.sessionDenyWriteActionOnBuild.fileExists).toBe(true);
      expect(permissions.sessionDenyEditActionOnBuild.fileExists).toBe(false);
      expect(permissions.sessionUpdateDenyEditOnBuild.fileExists).toBe(false);
      expect(permissions.sessionDenyReadOnBuild.assistantText).toContain("No tool named");
      expect(permissions.sessionUpdateDenyReadOnBuild.assistantText).toContain("No tool named");
      expect(permissions.sessionAllowEditOverrideCreate.fileExists).toBe(true);
      expect(permissions.sessionAllowEditOverrideUpdate.fileExists).toBe(true);

      // 心跳：server.connected 后立刻有 `: heartbeat` 注释；长跑 16s 时第二次出现于 ~15005ms（见文档）
      expect(heartbeat.status).toBe(200);
      expect(heartbeat.contentType).toContain("text/event-stream");
      expect(heartbeat.sawComment).toBe(true);
      expect(heartbeat.commentLines).toContain(": heartbeat");

      // 断线：无自动重连；传输错误为 ClientError Transport；控制桥重启后可重新订阅
      expect(reconnect.bridgeRestored).toBe(true);
      expect(reconnect.autoReconnected).toBe(false);
      expect(
        (reconnect.firstSubscriptionAttempts as any[]).some((a) => a.firstEvent === "server.connected"),
      ).toBe(true);
      expect(reconnect.settledAfterKill).toBe(true);
      expect(reconnect.errorAfterKill?.reason).toBe("Transport");

      // 清理
      expect(result.cleanup.containerRemoved).toBe(true);
      expect(result.cleanup.tempRootRemoved).toBe(true);
    },
    180_000,
  );
});
