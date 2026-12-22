import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { OpenCode } from "@opencode/client";
import { BudgetMeter, type Spend } from "../model-proxy-usage/budget.ts";
import { handleModelProxyRequest, type ProxyEvent } from "../model-proxy-usage/proxy.ts";
import { startAllowlistProxy, type ProxyEvent as AllowlistProxyEvent } from "./allowlist-proxy.ts";
import { startMockUpstream } from "./mock-upstream.ts";
import { createUdsFetch } from "./uds-fetch.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP_BASE = process.env.GHW_POC_TMP ?? "/tmp/opencode";
const IMAGE_SCRIPTS = ["Dockerfile", "forwarder.mjs", "control-bridge.mjs", "check.mjs"] as const;
const FIXTURE_MARKER = "sandbox-chain-fixture-69";

export interface SandboxChainOptions {
  tmpBase?: string;
  image?: string;
  opencodeBinary?: string;
  rebuildImage?: boolean;
  allowlist?: readonly string[];
  /** bridge：prepare 容器带网经 host.docker.internal 访问代理；uds：prepare 容器 --network none 经 UDS 访问代理。 */
  prepareMode?: "bridge" | "uds";
  log?: (scope: string, line: string) => void;
  timeoutMs?: number;
}

export interface SandboxChainResult {
  tmpRoot: string;
  image: { name: string; built: boolean; buildMs: number };
  timings: {
    totalMs: number;
    cloneMs: number;
    prepareMs: number;
    agentStartMs: number;
    agentReadyMs: number;
    securityCheckMs: number;
    sessionMs: number;
  };
  clone: {
    dir: string;
    remote: string;
    baseSha: string;
    shallow: boolean;
    independentGitDir: boolean;
    preparedArtifactsVisible: boolean;
  };
  prepare: {
    containerName: string;
    mode: "bridge" | "uds";
    exitCode: number;
    removedBeforeAgent: boolean;
    installSeen: boolean;
    markers: Record<string, string>;
    proxyEvents: AllowlistProxyEvent[];
    allowedProxyObserved: boolean;
    deniedProxyObserved: boolean;
  };
  agent: {
    containerName: string;
    containerId: string;
    networkMode: string;
    securityChecks: Record<string, unknown>;
    securityChecksRaw: string;
  };
  opencode: {
    serverInfo: { version?: string; pid?: number; urls?: string[] };
    sessionId: string;
    outcome: string | undefined;
    assistantText: string;
    messageTypes: string[];
    assistantContentTypes: string[];
    sessionTokens: unknown;
    requestCount: number;
    mockRequests: Array<{ index: number; model: string; roles: string[]; sawToolResult: boolean }>;
  };
  modelProxy: {
    socketPath: string;
    events: string[];
    usageEvents: number;
    job: Spend;
    daily: Spend;
    requests: number;
  };
  cleanup: {
    agentRemoved: boolean;
    tempRootRemoved: boolean;
  };
}

export interface ImageInfo {
  name: string;
  built: boolean;
  buildMs: number;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function runCommand(
  cmd: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<RunResult> {
  const proc = Bun.spawn([cmd, ...args], {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

export async function dockerAvailable(): Promise<boolean> {
  const result = await runCommand("docker", ["version", "--format", "{{.Server.Version}}"]);
  return result.code === 0;
}

export async function ensureSandboxImage(options: {
  image?: string;
  opencodeBinary?: string;
  rebuildImage?: boolean;
  tmpBase?: string;
} = {}): Promise<ImageInfo> {
  const image = options.image ?? "ghw-sandbox-p0:local";
  const opencodeBinary = options.opencodeBinary ?? "/usr/bin/opencode";
  const tmpBase = options.tmpBase ?? TMP_BASE;
  if (!options.rebuildImage) {
    const existing = await runCommand("docker", ["image", "inspect", image]);
    if (existing.code === 0) return { name: image, built: false, buildMs: 0 };
  }
  if (!existsSync(opencodeBinary)) {
    throw new Error(`opencode binary not found: ${opencodeBinary}`);
  }
  await mkdir(tmpBase, { recursive: true });
  const contextDir = await mkdtemp(join(tmpBase, "ghw-sandbox-image-"));
  const dockerConfigDir = join(tmpBase, "docker-config");
  await mkdir(dockerConfigDir, { recursive: true });
  try {
    for (const file of IMAGE_SCRIPTS) {
      await cp(join(HERE, "image", file), join(contextDir, file));
    }
    await cp(opencodeBinary, join(contextDir, "opencode"));
    const startedAt = Date.now();
    // 使用独立 DOCKER_CONFIG，避免宿主机 ~/.docker/buildx 权限问题，也不读取用户 docker 凭据。
    const build = await runCommand("docker", ["build", "--tag", image, contextDir], {
      env: { DOCKER_CONFIG: dockerConfigDir },
    });
    if (build.code !== 0) {
      throw new Error(`docker build failed (${build.code}): ${build.stderr || build.stdout}`);
    }
    return { name: image, built: true, buildMs: Date.now() - startedAt };
  } finally {
    await rm(contextDir, { recursive: true, force: true });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseMarkers(stdout: string): Record<string, string> {
  const markers: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const match = /^([a-z0-9_]+)=(.*)$/.exec(line.trim());
    if (match?.[1]) markers[match[1]] = match[2] ?? "";
  }
  return markers;
}

async function createFixtureRepo(tmpRoot: string): Promise<{
  remote: string;
  cloneDir: string;
  baseSha: string;
}> {
  const remote = join(tmpRoot, "remote.git");
  const seed = join(tmpRoot, "seed");
  const cloneDir = join(tmpRoot, "clone");
  const isolatedEnv = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = async (args: string[], cwd = tmpRoot) => {
    const result = await runCommand("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: isolatedEnv,
    });
    if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  await git(["init", "--quiet", "--bare", "-b", "main", remote]);
  await git(["init", "--quiet", "-b", "main", seed]);
  await mkdir(join(seed, "src"), { recursive: true });
  await writeFile(
    join(seed, "package.json"),
    JSON.stringify(
      {
        name: "sandbox-chain-fixture",
        private: true,
        version: "1.0.0",
        dependencies: { "is-number": "7.0.0" },
      },
      null,
      2,
    ) + "\n",
  );
  await writeFile(
    join(seed, "README.md"),
    `# Sandbox chain fixture\n\n${FIXTURE_MARKER}\n`,
  );
  await writeFile(join(seed, "src", "demo.txt"), "sandbox workspace source\n");
  await git(["add", "-A"], seed);
  await git(
    ["-c", "user.name=ghw-fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture"],
    seed,
  );
  await git(["remote", "add", "origin", remote], seed);
  await git(["push", "--quiet", "origin", "main"], seed);
  const baseSha = await git(["rev-parse", "HEAD"], seed);
  await git(["clone", "--quiet", "--depth", "1", `file://${remote}`, cloneDir]);
  return { remote, cloneDir, baseSha };
}

function opencodeConfigJson(): string {
  return (
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        share: "disabled",
        update: "disable",
        default_agent: "build",
        providers: {
          mock: {
            name: "mock",
            package: "@opencode/ai/providers/openai-compatible",
            settings: {
              provider: "mock",
              baseURL: "http://127.0.0.1:11434/v1/",
              apiKey: "sandbox-placeholder-not-a-real-key",
            },
            models: {
              "mock-model": {
                name: "Mock Model",
                family: "mock",
                limit: { context: 128000, output: 4096 },
                capabilities: { tools: true, input: ["text"], output: ["text"] },
              },
            },
          },
        },
        model: { providerID: "mock", id: "mock-model" },
        permissions: [
          { action: "webfetch", resource: "*", effect: "deny" },
          { action: "websearch", resource: "*", effect: "deny" },
        ],
      },
      null,
      2,
    ) + "\n"
  );
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, intervalMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  return false;
}

function summarizeProxyEvent(event: ProxyEvent): string {
  switch (event.type) {
    case "request":
      return `request job=${event.jobId} protocol=${event.protocol} model=${event.model} stream=${event.stream}`;
    case "usage":
      return `usage job=${event.jobId} stage=${event.stage} in=${event.usage.inputTokens} out=${event.usage.outputTokens} costUsd=${event.costUsd.toFixed(8)} allowed=${event.verdict.allowed}`;
    case "degraded":
      return `degraded job=${event.jobId} reason=${event.reason}`;
    case "budget_blocked":
      return `blocked job=${event.jobId} tripped=${event.verdict.tripped}`;
    case "budget_aborted":
      return `aborted job=${event.jobId} tripped=${event.verdict.tripped}`;
    case "upstream_error":
      return `upstream_error job=${event.jobId} ${event.message}`;
  }
}

/**
 * 完整沙箱链路原型：
 * 独立浅克隆 → prepare 容器（bridge + 域名白名单 CONNECT 代理装依赖）→ 销毁 →
 * agent 容器（--network none + 只读根 + cap-drop + UDS modelProxy + UDS 控制桥）→
 * 宿主用 @opencode/client 经 UDS 驱动容器内临时 opencode server 完成一次只读会话。
 */
export async function runSandboxChain(options: SandboxChainOptions = {}): Promise<SandboxChainResult> {
  const tmpBase = options.tmpBase ?? TMP_BASE;
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? 45_000;
  const allowlist = options.allowlist ?? ["registry.npmjs.org"];
  const prepareMode = options.prepareMode ?? "bridge";
  const totalStartedAt = Date.now();
  const image = await ensureSandboxImage({
    image: options.image,
    opencodeBinary: options.opencodeBinary,
    rebuildImage: options.rebuildImage,
    tmpBase,
  });
  log("image", `${image.name} built=${image.built} buildMs=${image.buildMs}`);

  await mkdir(tmpBase, { recursive: true });
  const tmpRoot = await mkdtemp(join(tmpBase, "ghw-sandbox-chain-"));
  const tag = randomBytes(4).toString("hex");
  const prepareContainer = `ghw-p0-prepare-${tag}`;
  const agentContainer = `ghw-p0-agent-${tag}`;
  const runDir = join(tmpRoot, "run");
  const configDir = join(tmpRoot, "opencode-config");
  const cloneDir = join(tmpRoot, "clone");

  let allowlistProxy: Awaited<ReturnType<typeof startAllowlistProxy>> | undefined;
  let mockUpstream: ReturnType<typeof startMockUpstream> | undefined;
  let modelSocketServer: { stop(force?: boolean): unknown } | undefined;
  let agentStarted = false;
  let agentRemoved = false;
  let prepareRemovedBeforeAgent = false;
  const cleanup = {
    agentRemoved: false,
    tempRootRemoved: false,
  };

  try {
    await mkdir(runDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "opencode.json"), opencodeConfigJson());

    // 1) 任务独立浅克隆
    const cloneStartedAt = Date.now();
    const fixture = await createFixtureRepo(tmpRoot);
    const cloneMs = Date.now() - cloneStartedAt;
    const shallow =
      (await runCommand("git", ["rev-parse", "--is-shallow-repository"], { cwd: fixture.cloneDir })).stdout.trim() ===
      "true";
    const gitDir = (await runCommand("git", ["rev-parse", "--absolute-git-dir"], { cwd: fixture.cloneDir })).stdout.trim();
    const independentGitDir = gitDir.startsWith(fixture.cloneDir);
    log(
      "clone",
      `base=${fixture.baseSha.slice(0, 12)} shallow=${shallow} independentGitDir=${independentGitDir} ms=${cloneMs}`,
    );

    // 2) prepare 容器：域名白名单 CONNECT 代理（bridge 或 UDS 转发）
    const prepareProxySocket = join(runDir, "prepare-proxy.sock");
    if (prepareMode === "uds") {
      try {
        await rm(prepareProxySocket, { force: true });
      } catch {
        // 忽略不存在的旧 socket。
      }
    }
    allowlistProxy = await startAllowlistProxy({
      allowlist,
      ...(prepareMode === "uds" ? { unix: prepareProxySocket } : { hostname: "0.0.0.0" }),
      onEvent: (event) => {
        log(
          "proxy",
          `${event.kind} host=${event.host}:${event.port} allowed=${event.allowed}${event.reason ? ` reason=${event.reason}` : ""}`,
        );
      },
    });
    const prepareProxyUrl =
      prepareMode === "uds" ? "http://127.0.0.1:18080" : `http://host.docker.internal:${allowlistProxy.port}`;
    const prepareForwarder =
      prepareMode === "uds"
        ? `node /opt/ghw/forwarder.mjs 127.0.0.1 18080 /run/ghw/prepare-proxy.sock >/tmp/prepare-forwarder.log 2>&1 &\nsleep 0.3\n`
        : "";
    const prepareScript = `
set -eu
${prepareForwarder}mkdir -p /tmp/home /tmp/npm-cache
echo "prepare_uid=$(id -u)"
if [ -e /var/run/docker.sock ]; then echo "prepare_docker_socket=present"; exit 11; fi
echo "prepare_docker_socket=absent"
if [ -e /home/devcxl ]; then echo "prepare_host_home=present"; exit 12; fi
echo "prepare_host_home=absent"
curl -sS --max-time 20 -o /dev/null -w "proxy_allowed_http=%{http_code}\\n" -x "$HTTPS_PROXY" https://registry.npmjs.org/is-number
set +e
curl -sS --max-time 20 -o /dev/null -w "proxy_denied_http=%{http_code}\\n" -x "$HTTPS_PROXY" https://api.github.com/
echo "proxy_denied_curl_exit=$?"
curl -sS --max-time 8 -o /dev/null -w "direct_egress_http=%{http_code}\\n" --noproxy "*" https://api.github.com/
echo "direct_egress_curl_exit=$?"
set -e
cd /workspace
npm install --no-audit --no-fund
node -e "const n=require('is-number'); console.log('prepare_is_number=' + (n(2) === true && n('x') === false));"
echo "prepare_done=true"
`;
    const prepareStartedAt = Date.now();
    const prepareRun = await runCommand("docker", [
      "run",
      "--rm",
      "--name",
      prepareContainer,
      "--user",
      "1000:1000",
      ...(prepareMode === "uds"
        ? ["--network", "none", "-v", `${runDir}:/run/ghw:rw`]
        : ["--network", "bridge", "--add-host", "host.docker.internal:host-gateway"]),
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,size=512m,mode=1777",
      "-v",
      `${fixture.cloneDir}:/workspace:rw`,
      "-e",
      "HOME=/tmp/home",
      "-e",
      "npm_config_cache=/tmp/npm-cache",
      "-e",
      "npm_config_fund=false",
      "-e",
      "npm_config_audit=false",
      "-e",
      "npm_config_update_notifier=false",
      `-e`,
      `HTTP_PROXY=${prepareProxyUrl}`,
      `-e`,
      `HTTPS_PROXY=${prepareProxyUrl}`,
      `-e`,
      `http_proxy=${prepareProxyUrl}`,
      `-e`,
      `https_proxy=${prepareProxyUrl}`,
      "-e",
      "NO_PROXY=",
      "-e",
      "no_proxy=",
      image.name,
      "sh",
      "-c",
      prepareScript,
    ]);
    const prepareMs = Date.now() - prepareStartedAt;
    log("prepare", `exit=${prepareRun.code} ms=${prepareMs}`);
    for (const line of prepareRun.stdout.trim().split("\n")) {
      if (line.trim()) log("prepare", line.trim());
    }
    if (prepareRun.stderr.trim()) log("prepare", `stderr=${prepareRun.stderr.trim().slice(0, 400)}`);
    if (prepareRun.code !== 0) {
      throw new Error(`prepare container failed (${prepareRun.code}): ${prepareRun.stderr || prepareRun.stdout}`);
    }
    const prepareMarkers = parseMarkers(prepareRun.stdout);
    const prepareInspect = await runCommand("docker", ["container", "inspect", prepareContainer]);
    prepareRemovedBeforeAgent = prepareInspect.code !== 0;
    const preparedArtifactsVisible = existsSync(join(fixture.cloneDir, "node_modules", "is-number", "package.json"));
    log(
      "prepare",
      `removedBeforeAgent=${prepareRemovedBeforeAgent} node_modulesVisible=${preparedArtifactsVisible} proxyAllowed=${prepareMarkers.proxy_allowed_http ?? "?"} proxyDenied=${prepareMarkers.proxy_denied_http ?? "?"}`,
    );

    // 3) 宿主 modelProxy 只监听任务专属 UDS；mock 上游只在宿主回环
    mockUpstream = startMockUpstream({ readPath: "/workspace/README.md" });
    const meter = new BudgetMeter({
      perJobUsd: 1,
      perJobTokens: 1_000_000,
      dailyUsd: 10,
      dailyTokens: 10_000_000,
    });
    const proxyEvents: ProxyEvent[] = [];
    const proxyEventSummaries: string[] = [];
    const modelSocketPath = join(runDir, "model.sock");
    try {
      await rm(modelSocketPath, { force: true });
    } catch {
      // 忽略不存在的旧 socket。
    }
    const proxyOptions = {
      upstreamBaseUrl: mockUpstream.url,
      meter,
      prices: { "mock-model": { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6 } },
      onEvent: (event: ProxyEvent) => {
        proxyEvents.push(event);
        const summary = summarizeProxyEvent(event);
        proxyEventSummaries.push(summary);
        log("modelProxy", summary);
      },
    };
    const modelServer = Bun.serve({
      unix: modelSocketPath,
      fetch: (req: Request) => handleModelProxyRequest(req, proxyOptions),
    } as unknown as Parameters<typeof Bun.serve>[0]);
    modelSocketServer = modelServer;
    log("modelProxy", `unix=${modelSocketPath}`);

    // 4) agent 容器：--network none，共享克隆，仅挂载任务 UDS 目录与只读配置
    const password = randomBytes(18).toString("base64url");
    const agentScript = `
set -eu
mkdir -p "$HOME" "$XDG_STATE_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME"
node /opt/ghw/forwarder.mjs 127.0.0.1 11434 /run/ghw/model.sock >/tmp/forwarder.log 2>&1 &
node /opt/ghw/control-bridge.mjs /run/ghw/control.sock 127.0.0.1 4096 >/tmp/control.log 2>&1 &
exec /usr/local/bin/opencode serve --hostname 127.0.0.1 --port 4096 --log-level warn
`;
    const agentStartAt = Date.now();
    const agentRun = await runCommand("docker", [
      "run",
      "-d",
      "--name",
      agentContainer,
      "--user",
      "1000:1000",
      "--network",
      "none",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,size=512m,mode=1777",
      "--pids-limit",
      "256",
      "--memory",
      "2g",
      "--cpus",
      "2",
      "-v",
      `${fixture.cloneDir}:/workspace:rw`,
      "-v",
      `${runDir}:/run/ghw:rw`,
      "-v",
      `${configDir}:/etc/ghw-opencode:ro`,
      "-e",
      "HOME=/tmp/home",
      "-e",
      "XDG_STATE_HOME=/tmp/state",
      "-e",
      "XDG_DATA_HOME=/tmp/data",
      "-e",
      "XDG_CACHE_HOME=/tmp/cache",
      "-e",
      "TMPDIR=/tmp",
      "-e",
      "OPENCODE_CONFIG_DIR=/etc/ghw-opencode",
      `-e`,
      `OPENCODE_SERVER_PASSWORD=${password}`,
      "-e",
      "NO_COLOR=1",
      image.name,
      "sh",
      "-c",
      agentScript,
    ]);
    if (agentRun.code !== 0) {
      throw new Error(`agent container start failed: ${agentRun.stderr || agentRun.stdout}`);
    }
    agentStarted = true;
    const agentContainerId = agentRun.stdout.trim();
    const agentStartMs = Date.now() - agentStartAt;
    log("agent", `container=${agentContainer} id=${agentContainerId.slice(0, 12)} startMs=${agentStartMs}`);

    const controlSocket = join(runDir, "control.sock");
    const controlFetch = createUdsFetch(controlSocket);
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    const readyStartedAt = Date.now();
    let serverInfo: { version?: string; pid?: number; urls?: string[] } = {};
    let lastReadyError = "";
    const ready = await waitFor(
      async () => {
        try {
          const response = await controlFetch(
            "http://opencode.local/api/location?location[directory]=/workspace",
            { headers: { authorization } },
          );
          if (response.status === 200) {
            await response.text();
            return true;
          }
          lastReadyError = `status=${response.status} body=${(await response.text()).slice(0, 120)}`;
          return false;
        } catch (error) {
          lastReadyError = error instanceof Error ? error.message : String(error);
          return false;
        }
      },
      Math.min(timeoutMs, 25_000),
      100,
    );
    const agentReadyMs = Date.now() - readyStartedAt;
    if (!ready) {
      const logs = await runCommand("docker", ["logs", agentContainer]);
      const debug = await runCommand("docker", [
        "exec",
        agentContainer,
        "sh",
        "-c",
        "ls -la /run/ghw; echo ---control; cat /tmp/control.log 2>&1; echo ---forwarder; cat /tmp/forwarder.log 2>&1; echo ---probe; node -e 'fetch(\"http://127.0.0.1:4096/api/server\",{headers:{authorization:\"Basic \"+Buffer.from(\"opencode:\"+process.env.OPENCODE_SERVER_PASSWORD).toString(\"base64\")}}).then(async r=>console.log(r.status,(await r.text()).slice(0,200))).catch(e=>console.log(\"ERR\",e.message))'",
      ]);
      throw new Error(
        `opencode server not ready over control UDS after ${agentReadyMs}ms lastError=${lastReadyError}\nlogs:\n${logs.stdout}\n${logs.stderr}\ndebug:\n${debug.stdout}\n${debug.stderr}`,
      );
    }
    const versionResult = await runCommand("docker", ["exec", agentContainer, "opencode", "--version"]);
    serverInfo = {
      version: versionResult.stdout.trim().replace(/^opencode\s+/, ""),
      urls: ["uds:///run/ghw/control.sock -> http://127.0.0.1:4096"],
    };
    log(
      "agent",
      `opencode ready over UDS ms=${agentReadyMs} version=${serverInfo.version ?? "?"}`,
    );

    // 5) 隔离面自检（非 root、无宿主 HOME/密钥/docker.sock、无外网、共享克隆可见）
    const securityStartedAt = Date.now();
    const securityRun = await runCommand("docker", ["exec", agentContainer, "node", "/opt/ghw/check.mjs"]);
    const securityCheckMs = Date.now() - securityStartedAt;
    if (securityRun.code !== 0) {
      throw new Error(`sandbox self-check failed (${securityRun.code}): ${securityRun.stderr || securityRun.stdout}`);
    }
    const securityChecks = JSON.parse(securityRun.stdout) as Record<string, unknown>;
    log(
      "security",
      `uid=${String(securityChecks.uid)} home=${String(securityChecks.home)} dnsReachable=${String((securityChecks.dns as { ok?: boolean })?.ok)} tcpPublic=${String((securityChecks.tcpPublic as { ok?: boolean })?.ok)} dockerSocketAbsent=${String(securityChecks.dockerSocketAbsent)}`,
    );

    // 6) 宿主经 @opencode/client + UDS fetch 驱动沙箱内 opencode server
    const client = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: controlFetch,
      headers: { authorization },
    });
    const sessionStartedAt = Date.now();
    const session = await client.session.create({
      title: "sandbox-p0-read",
      model: { providerID: "mock", id: "mock-model" },
      location: { directory: "/workspace" },
      agent: "build",
    });
    log("opencode", `session=${session.id} created`);
    await client.session.prompt({
      sessionID: session.id,
      text: "Read README.md and reply with the fixture marker.",
    });
    let currentSession = await client.session.get({ sessionID: session.id });
    const finished = await waitFor(
      async () => {
        currentSession = await client.session.get({ sessionID: session.id });
        return currentSession.outcome !== undefined;
      },
      timeoutMs,
      100,
    );
    const sessionMs = Date.now() - sessionStartedAt;
    if (!finished) {
      throw new Error(`opencode session did not finish within ${timeoutMs}ms`);
    }
    const messages = await client.message.list({ sessionID: session.id });
    const messageTypes = messages.data.map((message) => message.type);
    const assistantMessages = messages.data.filter((message) => message.type === "assistant");
    const assistantContentTypes: string[] = [];
    let assistantText = "";
    for (const message of assistantMessages) {
      const content = (message as { content?: Array<{ type?: string; text?: string }> }).content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (typeof block.type === "string") assistantContentTypes.push(block.type);
        if (block.type === "text" && typeof block.text === "string") assistantText += block.text;
      }
    }
    log(
      "opencode",
      `outcome=${currentSession.outcome} ms=${sessionMs} messages=${messageTypes.join(",")} assistantContent=${assistantContentTypes.join(",")}`,
    );
    log("opencode", `assistantText=${assistantText.slice(0, 200)}`);

    // 给 modelProxy 一个事件循环窗口落完尾部记录。
    await sleep(50);
    const snapshot = meter.snapshot("default");
    const usageEvents = proxyEvents.filter((event) => event.type === "usage").length;
    const requests = proxyEvents.filter((event) => event.type === "request").length;
    log(
      "modelProxy",
      `requests=${requests} usageEvents=${usageEvents} jobTokens=${snapshot.job.tokens} jobUsd=${snapshot.job.usd.toFixed(8)}`,
    );

    const prepareRemovedBeforeAgentValue = prepareRemovedBeforeAgent;
    // 7) 清理 agent 容器并确认删除
    const rmAgent = await runCommand("docker", ["rm", "-f", agentContainer]);
    agentRemoved = rmAgent.code === 0;
    const inspectAfterRemove = await runCommand("docker", ["container", "inspect", agentContainer]);
    cleanup.agentRemoved = agentRemoved && inspectAfterRemove.code !== 0;
    agentStarted = false;
    log("cleanup", `agentRemoved=${cleanup.agentRemoved}`);

    const result: SandboxChainResult = {
      tmpRoot,
      image,
      timings: {
        totalMs: Date.now() - totalStartedAt,
        cloneMs,
        prepareMs,
        agentStartMs,
        agentReadyMs,
        securityCheckMs,
        sessionMs,
      },
      clone: {
        dir: fixture.cloneDir,
        remote: fixture.remote,
        baseSha: fixture.baseSha,
        shallow,
        independentGitDir,
        preparedArtifactsVisible,
      },
      prepare: {
        containerName: prepareContainer,
        mode: prepareMode,
        exitCode: prepareRun.code,
        removedBeforeAgent: prepareRemovedBeforeAgentValue,
        installSeen: prepareMarkers.prepare_done === "true",
        markers: prepareMarkers,
        proxyEvents: [...allowlistProxy.events],
        allowedProxyObserved: allowlistProxy.events.some(
          (event) => event.allowed && event.host === "registry.npmjs.org",
        ),
        deniedProxyObserved: allowlistProxy.events.some(
          (event) => !event.allowed && event.host === "api.github.com",
        ),
      },
      agent: {
        containerName: agentContainer,
        containerId: agentContainerId,
        networkMode: "none",
        securityChecks,
        securityChecksRaw: securityRun.stdout.trim(),
      },
      opencode: {
        serverInfo,
        sessionId: session.id,
        outcome: currentSession.outcome,
        assistantText,
        messageTypes,
        assistantContentTypes,
        sessionTokens: currentSession.tokens,
        requestCount: mockUpstream.requests.length,
        mockRequests: mockUpstream.requests.map(({ index, model, roles, sawToolResult }) => ({
          index,
          model,
          roles,
          sawToolResult,
        })),
      },
      modelProxy: {
        socketPath: modelSocketPath,
        events: proxyEventSummaries,
        usageEvents,
        job: snapshot.job,
        daily: snapshot.daily,
        requests,
      },
      cleanup,
    };

    await rm(tmpRoot, { recursive: true, force: true });
    cleanup.tempRootRemoved = !existsSync(tmpRoot);
    result.cleanup = cleanup;
    return result;
  } finally {
    if (agentStarted) {
      await runCommand("docker", ["rm", "-f", agentContainer]);
    }
    if (modelSocketServer) {
      try {
        await modelSocketServer.stop(true);
      } catch {
        // 忽略停止错误。
      }
    }
    await mockUpstream?.stop().catch(() => {});
    await allowlistProxy?.close().catch(() => {});
    try {
      await rm(join(runDir, "model.sock"), { force: true });
      await rm(join(runDir, "control.sock"), { force: true });
    } catch {
      // 忽略 socket 清理错误。
    }
    if (!cleanup.tempRootRemoved) {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}
