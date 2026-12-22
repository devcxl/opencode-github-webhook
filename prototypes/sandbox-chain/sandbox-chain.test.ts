import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { isHostAllowlisted, startAllowlistProxy } from "./allowlist-proxy.ts";
import { dockerAvailable, ensureSandboxImage, runSandboxChain } from "./sandbox.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function rawConnect(port: number, authority: string): Promise<{ status: number; head: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("rawConnect timeout"));
    }, 5000);
    socket.on("connect", () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\r\n\r\n")) {
        clearTimeout(timer);
        const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(buffer)?.[1] ?? 0);
        socket.destroy();
        resolve({ status, head: buffer });
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe("allowlist CONNECT proxy", () => {
  test("matches exact hosts and wildcard subdomains, default deny", () => {
    expect(isHostAllowlisted("registry.npmjs.org", ["registry.npmjs.org"])).toBe(true);
    expect(isHostAllowlisted("REGISTRY.NPMJS.ORG.", ["registry.npmjs.org"])).toBe(true);
    expect(isHostAllowlisted("api.github.com", ["registry.npmjs.org"])).toBe(false);
    expect(isHostAllowlisted("evil.registry.npmjs.org", ["registry.npmjs.org"])).toBe(false);
    expect(isHostAllowlisted("a.example.com", ["*.example.com"])).toBe(true);
    expect(isHostAllowlisted("example.com", ["*.example.com"])).toBe(false);
    expect(isHostAllowlisted("anything.invalid", [])).toBe(false);
  });

  test("tunnels allowlisted CONNECT target and rejects non-allowlisted host", async () => {
    const echoServer = net.createServer((socket) => {
      socket.on("data", (chunk) => socket.write(chunk));
    });
    await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => echoServer.close(() => resolve()));
    });
    const address = echoServer.address();
    const echoPort = typeof address === "object" && address ? address.port : 0;

    const proxy = await startAllowlistProxy({ allowlist: ["127.0.0.1", "registry.npmjs.org"] });
    cleanups.push(() => proxy.close());

    const allowed = await rawConnect(proxy.port, `127.0.0.1:${echoPort}`);
    expect(allowed.status).toBe(200);
    expect(allowed.head).toContain("200 Connection Established");

    const denied = await rawConnect(proxy.port, "api.github.com:443");
    expect(denied.status).toBe(403);
    expect(proxy.events).toContainEqual({
      kind: "connect",
      host: "api.github.com",
      port: 443,
      allowed: false,
      reason: "not-allowlisted",
    });
    expect(proxy.events.some((event) => event.allowed && event.host === "127.0.0.1")).toBe(true);
  });

  test("rejects malformed CONNECT authority", async () => {
    const proxy = await startAllowlistProxy({ allowlist: ["registry.npmjs.org"] });
    cleanups.push(() => proxy.close());
    const malformed = await rawConnect(proxy.port, "registry.npmjs.org:notaport");
    expect(malformed.status).toBe(400);
    expect(proxy.events.some((event) => event.reason === "invalid-authority")).toBe(true);
  });
});

const dockerOk = await dockerAvailable();
const runDockerIntegration = dockerOk && process.env.GHW_SKIP_DOCKER_TESTS !== "1";

describe("docker sandbox chain", () => {
  test.skipIf(!runDockerIntegration)(
    "prepare via allowlist proxy -> destroy -> agent --network none + UDS modelProxy + opencode session",
    async () => {
      const image = await ensureSandboxImage();
      const result = await runSandboxChain({ image: image.name, timeoutMs: 30_000 });

      // 独立浅克隆与 prepare 产物共享
      expect(result.clone.shallow).toBe(true);
      expect(result.clone.independentGitDir).toBe(true);
      expect(result.clone.preparedArtifactsVisible).toBe(true);

      // prepare：域名白名单代理放行 registry、拒绝非白名单；依赖装好；容器已销毁
      expect(result.prepare.exitCode).toBe(0);
      expect(result.prepare.installSeen).toBe(true);
      expect(result.prepare.removedBeforeAgent).toBe(true);
      expect(result.prepare.allowedProxyObserved).toBe(true);
      expect(result.prepare.deniedProxyObserved).toBe(true);
      expect(result.prepare.markers.prepare_uid).toBe("1000");
      expect(result.prepare.markers.prepare_docker_socket).toBe("absent");
      expect(result.prepare.markers.prepare_host_home).toBe("absent");
      expect(result.prepare.markers.prepare_is_number).toBe("true");
      expect(result.prepare.markers.proxy_allowed_http).toBe("200");
      expect(result.prepare.markers.proxy_denied_curl_exit).not.toBe("0");

      // agent：非 root、无宿主 HOME/密钥/Docker socket、无外网、仅 lo、共享克隆可用
      const checks = result.agent.securityChecks as Record<string, any>;
      expect(result.agent.networkMode).toBe("none");
      expect(checks.uid).toBe(1000);
      expect(checks.uid).not.toBe(0);
      expect(checks.home).toBe("/tmp/home");
      expect(checks.homeIsHostHome).toBe(false);
      expect(checks.hostHomeMounted).toBe(false);
      expect(checks.dockerSocketAbsent).toBe(true);
      expect(checks.secretPathsAbsent).toBe(true);
      expect(checks.presentForbiddenEnv).toEqual([]);
      expect(checks.dns?.ok).toBe(false);
      expect(checks.tcpPublic?.ok).toBe(false);
      expect(checks.tcpHostGateway?.ok).toBe(false);
      expect(checks.defaultRouteCount).toBe(0);
      expect(checks.interfaces).toEqual(["lo"]);
      expect(checks.modelSocketIsSocket).toBe(true);
      expect(checks.controlSocketIsSocket).toBe(true);
      expect(checks.workspace?.readable).toBe(true);
      expect(checks.workspace?.nodeModulesPresent).toBe(true);
      expect(checks.workspace?.isNumberWorks).toBe(true);

      // 沙箱内 opencode 被宿主经 UDS 驱动完成只读会话，实际调用 read 工具
      expect(result.opencode.serverInfo.version).toBeTruthy();
      expect(result.opencode.outcome).toBe("succeeded");
      expect(result.opencode.messageTypes).toContain("assistant");
      expect(result.opencode.assistantContentTypes).toContain("text");
      expect(result.opencode.assistantContentTypes).toContain("tool");
      expect(result.opencode.assistantText).toContain("sandbox-chain-fixture-69");
      expect(result.opencode.mockRequests.length).toBe(2);
      expect(result.opencode.mockRequests[1]?.sawToolResult).toBe(true);

      // modelProxy 只经 UDS 转发，流式 usage 非 0 且计价正确
      expect(result.modelProxy.requests).toBe(2);
      expect(result.modelProxy.usageEvents).toBe(2);
      expect(result.modelProxy.job.tokens).toBe(330);
      expect(result.modelProxy.job.inputTokens).toBe(300);
      expect(result.modelProxy.job.outputTokens).toBe(30);
      expect(result.modelProxy.job.estimated).toBe(false);
      expect(result.modelProxy.job.usd).toBeCloseTo(0.000063, 10);

      // 清理
      expect(result.cleanup.agentRemoved).toBe(true);
      expect(result.cleanup.tempRootRemoved).toBe(true);
      expect(result.timings.totalMs).toBeLessThan(60_000);
    },
    180_000,
  );

  test.skipIf(!runDockerIntegration)(
    "prepare over UDS proxy with --network none blocks direct egress and still installs",
    async () => {
      const image = await ensureSandboxImage();
      const result = await runSandboxChain({
        image: image.name,
        prepareMode: "uds",
        timeoutMs: 30_000,
      });
      expect(result.prepare.mode).toBe("uds");
      expect(result.prepare.exitCode).toBe(0);
      expect(result.prepare.installSeen).toBe(true);
      expect(result.prepare.removedBeforeAgent).toBe(true);
      expect(result.prepare.allowedProxyObserved).toBe(true);
      expect(result.prepare.deniedProxyObserved).toBe(true);
      expect(result.prepare.markers.proxy_allowed_http).toBe("200");
      expect(result.prepare.markers.proxy_denied_curl_exit).not.toBe("0");
      expect(result.prepare.markers.direct_egress_http).toBe("000");
      expect(result.prepare.markers.prepare_is_number).toBe("true");
      expect(result.clone.preparedArtifactsVisible).toBe(true);
      expect(result.opencode.outcome).toBe("succeeded");
      expect(result.opencode.assistantText).toContain("sandbox-chain-fixture-69");
      expect(result.modelProxy.job.tokens).toBe(330);
      expect(result.cleanup.agentRemoved).toBe(true);
      expect(result.cleanup.tempRootRemoved).toBe(true);
    },
    180_000,
  );
});
