import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { OpenCode } from "@opencode/client";
import { BudgetMeter } from "../model-proxy-usage/budget.ts";
import { handleModelProxyRequest } from "../model-proxy-usage/proxy.ts";
import { ensureSandboxImage, runCommand } from "./sandbox.ts";
import { startMockProvider } from "./mock-provider.ts";
import { createUdsFetch } from "./uds-fetch.ts";

const TMP_BASE = process.env.GHW_POC_TMP ?? "/tmp/opencode";

export interface SdkProbeOptions {
  tmpBase?: string;
  image?: string;
  log?: (scope: string, line: string) => void;
  timeoutMs?: number;
  heartbeatMs?: number;
}

export interface SdkProbeResult {
  timings: { totalMs: number; containerStartMs: number; readyMs: number };
  providerProbe: Record<string, unknown>;
  agents: Record<string, unknown>;
  events: Record<string, unknown>;
  readSession: Record<string, unknown>;
  waitProbe: Record<string, unknown>;
  interruptProbe: Record<string, unknown>;
  permissionProbe: Record<string, unknown>;
  heartbeatProbe: Record<string, unknown>;
  reconnectProbe: Record<string, unknown>;
  cleanup: { containerRemoved: boolean; tempRootRemoved: boolean };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probeConfigJson(): string {
  const model = {
    name: "Mock Model",
    family: "mock",
    limit: { context: 128000, output: 4096 },
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: { input: 0.15, output: 0.6, cache: { read: 0.075, write: 0 } },
  };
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
            models: { "mock-model": model },
          },
        },
        model: { providerID: "mock", id: "mock-model" },
        agents: {
          "gh-readonly": {
            model: "mock/mock-model",
            description: "Read-only SDK probe agent",
            mode: "all",
            hidden: false,
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "write", resource: "*", effect: "deny" },
              { action: "edit", resource: "*", effect: "deny" },
              { action: "shell", resource: "*", effect: "deny" },
              { action: "webfetch", resource: "*", effect: "deny" },
              { action: "websearch", resource: "*", effect: "deny" },
            ],
          },
          "gh-edit-deny-only": {
            model: "mock/mock-model",
            description: "Agent denying edit action only",
            mode: "all",
            hidden: true,
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "edit", resource: "*", effect: "deny" },
            ],
          },
          "gh-write-deny-only": {
            model: "mock/mock-model",
            description: "Agent denying write action only",
            mode: "all",
            hidden: true,
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "write", resource: "*", effect: "deny" },
            ],
          },
        },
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

function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const extra = error as Error & { cause?: unknown; detail?: unknown; reason?: unknown };
    return {
      name: error.name,
      message: error.message,
      cause:
        extra.cause instanceof Error
          ? { name: extra.cause.name, message: extra.cause.message }
          : extra.cause,
      detail: extra.detail,
      reason: extra.reason,
    };
  }
  return { value: String(error) };
}

async function awaitOutcome(
  client: ReturnType<typeof OpenCode.make>,
  sessionID: string,
  timeoutMs: number,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  let current = await client.session.get({ sessionID });
  while (current.outcome === undefined && Date.now() < deadline) {
    await sleep(60);
    current = await client.session.get({ sessionID });
  }
  if (current.outcome === undefined) throw new Error(`session ${sessionID} did not finish in ${timeoutMs}ms`);
  return current as unknown as Record<string, any>;
}

function summarizeMessages(messages: Array<Record<string, any>>) {
  const messageTypes = messages.map((message) => message.type);
  const assistantContentTypes: string[] = [];
  let assistantText = "";
  let toolBlocks: unknown[] = [];
  for (const message of messages) {
    if (message.type !== "assistant") continue;
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block?.type === "string") assistantContentTypes.push(block.type);
      if (block?.type === "text" && typeof block.text === "string") assistantText += block.text;
      if (block?.type === "tool") toolBlocks.push(block);
    }
  }
  return {
    messageTypes,
    assistantContentTypes,
    assistantText,
    toolBlocksPreview: toolBlocks.map((block) => JSON.stringify(block).slice(0, 500)),
  };
}

export async function runSdkProbe(options: SdkProbeOptions = {}): Promise<SdkProbeResult> {
  const tmpBase = options.tmpBase ?? TMP_BASE;
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? 20_000;
  const heartbeatMs = options.heartbeatMs ?? 6_000;
  const totalStartedAt = Date.now();
  const image = await ensureSandboxImage({ image: options.image, tmpBase });
  await mkdir(tmpBase, { recursive: true });
  const tmpRoot = await mkdtemp(join(tmpBase, "ghw-sdk-probe-"));
  const workspace = join(tmpRoot, "workspace");
  const runDir = join(tmpRoot, "run");
  const configDir = join(tmpRoot, "opencode-config");
  const tag = randomBytes(4).toString("hex");
  const containerName = `ghw-sdk-probe-${tag}`;
  const modelSocketPath = join(runDir, "model.sock");
  const controlSocketPath = join(runDir, "control.sock");
  let containerStarted = false;
  let modelServer: { stop(force?: boolean): unknown } | undefined;
  let mockProvider: ReturnType<typeof startMockProvider> | undefined;
  const cleanup = { containerRemoved: false, tempRootRemoved: false };

  try {
    await mkdir(workspace, { recursive: true });
    await mkdir(runDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await writeFile(join(workspace, "README.md"), "# SDK probe fixture\n\nsdk-probe-fixture-66\n");
    await writeFile(join(configDir, "opencode.json"), probeConfigJson());
    log("setup", `tmpRoot=${tmpRoot}`);

    mockProvider = startMockProvider({ slowDurationMs: 20_000, chunkMs: 120 });
    const meter = new BudgetMeter({
      perJobUsd: 5,
      perJobTokens: 1_000_000,
      dailyUsd: 50,
      dailyTokens: 10_000_000,
    });
    const price = { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6, cacheReadUsdPerMillion: 0.075 };
    const proxyEvents: string[] = [];
    const modelServerInstance = Bun.serve({
      unix: modelSocketPath,
      fetch: (req: Request) =>
        handleModelProxyRequest(req, {
          upstreamBaseUrl: mockProvider!.url,
          meter,
          prices: { "mock-model": price },
          onEvent: (event) => {
            proxyEvents.push(`${event.type}:${event.jobId}`);
          },
        }),
    } as unknown as Parameters<typeof Bun.serve>[0]);
    modelServer = modelServerInstance;
    log("setup", `mock=${mockProvider.url} modelSock=${modelSocketPath}`);

    const password = randomBytes(18).toString("base64url");
    const agentScript = `
set -eu
mkdir -p "$HOME" "$XDG_STATE_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME"
node /opt/ghw/forwarder.mjs 127.0.0.1 11434 /run/ghw/model.sock >/tmp/forwarder.log 2>&1 &
node /opt/ghw/control-bridge.mjs /run/ghw/control.sock 127.0.0.1 4096 >/tmp/control.log 2>&1 &
exec /usr/local/bin/opencode serve --hostname 127.0.0.1 --port 4096 --log-level warn
`;
    const containerStartAt = Date.now();
    const run = await runCommand("docker", [
      "run",
      "-d",
      "--name",
      containerName,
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
      `${workspace}:/workspace:rw`,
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
      "-e",
      `OPENCODE_SERVER_PASSWORD=${password}`,
      "-e",
      "NO_COLOR=1",
      image.name,
      "sh",
      "-c",
      agentScript,
    ]);
    if (run.code !== 0) throw new Error(`container start failed: ${run.stderr || run.stdout}`);
    containerStarted = true;
    const containerStartMs = Date.now() - containerStartAt;

    const controlFetch = createUdsFetch(controlSocketPath);
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    const headers = { authorization };
    const readyAt = Date.now();
    let ready = false;
    while (Date.now() - readyAt < 15_000) {
      try {
        const res = await controlFetch(
          "http://opencode.local/api/location?location[directory]=/workspace",
          { headers },
        );
        if (res.status === 200) {
          await res.text();
          ready = true;
          break;
        }
      } catch {
        // 继续等待。
      }
      await sleep(80);
    }
    const readyMs = Date.now() - readyAt;
    if (!ready) {
      const logs = await runCommand("docker", ["logs", containerName]);
      throw new Error(`opencode server not ready: ${logs.stdout}\n${logs.stderr}`);
    }
    log("setup", `container=${containerName} startMs=${containerStartMs} readyMs=${readyMs}`);

    const client = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: controlFetch,
      headers,
    });
    const rawJson = async (path: string, init?: RequestInit & { method?: string }) => {
      const response = await controlFetch(`http://opencode.local${path}`, {
        ...(init ?? {}),
        headers: { ...(init?.headers as Record<string, string> | undefined), ...headers },
      });
      const text = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { status: response.status, text, json };
    };

    // ---------- 5) provider/model 列表与配置注入 ----------
    // 刚就绪时 provider/model 域仍在异步初始化（先出现内置 opencode，再出现配置 provider）；
    // 轮询直到配置中的 mock provider 出现，并记录两段耗时。
    const catalogPollStartedAt = Date.now();
    let providerListPollCount = 0;
    let earlyProviderLength: number | null = null;
    let firstNonEmptyAfterReadyMs: number | null = null;
    let mockProviderReadyAfterReadyMs: number | null = null;
    let providerListRes: { status: number; text: string; json: any };
    while (true) {
      providerListRes = await rawJson("/api/provider?location[directory]=/workspace");
      providerListPollCount += 1;
      const list = Array.isArray(providerListRes.json?.data) ? providerListRes.json.data : [];
      if (earlyProviderLength === null) earlyProviderLength = list.length;
      if (firstNonEmptyAfterReadyMs === null && list.length > 0) {
        firstNonEmptyAfterReadyMs = Date.now() - catalogPollStartedAt;
      }
      if (list.some((provider: any) => provider?.id === "mock")) {
        mockProviderReadyAfterReadyMs = Date.now() - catalogPollStartedAt;
        break;
      }
      if (Date.now() - catalogPollStartedAt > 5000) break;
      await sleep(50);
    }
    const providerGetRes = await rawJson("/api/provider/mock?location[directory]=/workspace");
    const modelListRes = await rawJson("/api/model?location[directory]=/workspace");
    const configRes = await rawJson("/api/config");
    const agentListRes = await rawJson("/api/agent?location[directory]=/workspace");
    let sdkProviderList: unknown;
    let sdkProviderListError: unknown;
    try {
      sdkProviderList = await client.provider.list({ location: { directory: "/workspace" } });
    } catch (error) {
      sdkProviderListError = describeError(error);
    }
    let sdkProviderGet: unknown;
    let sdkProviderGetError: unknown;
    try {
      sdkProviderGet = await client.provider.get({
        providerID: "mock",
        location: { directory: "/workspace" },
      });
    } catch (error) {
      sdkProviderGetError = describeError(error);
    }
    let sdkAgentList: unknown;
    try {
      sdkAgentList = await client.agent.list({ location: { directory: "/workspace" } });
    } catch (error) {
      sdkAgentList = { error: describeError(error) };
    }
    const configDocs = Array.isArray(configRes.json) ? configRes.json : [];
    const configProviders = configDocs.flatMap((doc: any) =>
      doc?.info?.providers ? Object.keys(doc.info.providers) : [],
    );
    const configAgents = configDocs.flatMap((doc: any) =>
      doc?.info?.agents ? Object.keys(doc.info.agents) : [],
    );
    const providerProbe = {
      catalog: {
        earlyProviderLength,
        providerListPollCount,
        firstNonEmptyAfterReadyMs,
        mockProviderReadyAfterReadyMs,
        mockProviderReadySinceContainerStartMs: Date.now() - containerStartAt,
      },
      rawProviderList: {
        status: providerListRes.status,
        dataLength: Array.isArray((providerListRes.json as any)?.data)
          ? (providerListRes.json as any).data.length
          : null,
        bodyPreview: providerListRes.text.slice(0, 500),
      },
      rawProviderGet: {
        status: providerGetRes.status,
        bodyPreview: providerGetRes.text.slice(0, 800),
      },
      rawModelList: {
        status: modelListRes.status,
        dataLength: Array.isArray((modelListRes.json as any)?.data)
          ? (modelListRes.json as any).data.length
          : null,
        modelIds: Array.isArray((modelListRes.json as any)?.data)
          ? (modelListRes.json as any).data.map((m: any) => `${m.providerID}/${m.id}`)
          : [],
        bodyPreview: modelListRes.text.slice(0, 500),
      },
      config: {
        status: configRes.status,
        providerKeys: configProviders,
        agentKeys: configAgents,
        configPreview: configRes.text.slice(0, 1200),
      },
      sdkProviderList,
      sdkProviderListError,
      sdkProviderGet,
      sdkProviderGetError,
      sdkAgentListData: (sdkAgentList as any)?.data?.map((agent: any) => agent.id) ?? null,
    };
    log(
      "provider",
      `rawList=${providerListRes.status} len=${(providerListRes.json as any)?.data?.length} get=${providerGetRes.status} modelLen=${(modelListRes.json as any)?.data?.length} configProviders=${configProviders.join(",")} error=${sdkProviderListError ? JSON.stringify(sdkProviderListError) : "none"}`,
    );

    const agents = {
      rawAgentListStatus: agentListRes.status,
      rawAgentIds: ((agentListRes.json as any)?.data ?? []).map((agent: any) => agent.id),
      ghReadonly: ((agentListRes.json as any)?.data ?? []).find(
        (agent: any) => agent.id === "gh-readonly",
      ),
    };
    log("agents", `ids=${agents.rawAgentIds.join(",")}`);

    // ---------- 1) event.subscribe 事件采集（贯穿后续操作） ----------
    const eventTypes: Record<string, number> = {};
    const eventSamples: Record<string, unknown> = {};
    const eventKeys: Record<string, string[]> = {};
    let eventTotal = 0;
    let eventActivity = 0;
    let eventError: unknown;
    const eventsAbort = new AbortController();
    const eventsTask = (async () => {
      try {
        for await (const event of client.event.subscribe({
          signal: eventsAbort.signal,
          onActivity: () => {
            eventActivity += 1;
          },
        })) {
          const record = event as unknown as Record<string, unknown>;
          const type = String(record.type ?? "unknown");
          eventTotal += 1;
          eventTypes[type] = (eventTypes[type] ?? 0) + 1;
          if (!eventSamples[type]) {
            eventSamples[type] = JSON.parse(JSON.stringify(record));
            eventKeys[type] = Object.keys(record);
          }
        }
      } catch (error) {
        if (!eventsAbort.signal.aborted) eventError = describeError(error);
      }
    })();
    const eventStartDeadline = Date.now() + 3000;
    while (eventTotal === 0 && Date.now() < eventStartDeadline) await sleep(50);
    log(
      "events",
      `initialEvents=${eventTotal} types=${Object.keys(eventTypes).join(",")} activity=${eventActivity}`,
    );

    // ---------- 3) 带价格的只读会话：cost/tokens/stats ----------
    const readStartAt = Date.now();
    const readSession = await client.session.create({
      title: "probe-read",
      agent: "build",
      model: { providerID: "mock", id: "mock-model" },
      location: { directory: "/workspace" },
    });
    await client.session.prompt({
      sessionID: readSession.id,
      text: "READ_TEST Read README.md and reply with the marker.",
    });
    const readFinal = await awaitOutcome(client, readSession.id, timeoutMs);
    const readMessages = await client.message.list({ sessionID: readSession.id });
    const readSummarized = summarizeMessages(readMessages.data as Array<Record<string, any>>);
    let sdkStatsResult: unknown;
    let sdkStatsError: unknown;
    try {
      sdkStatsResult = await client.session.stats({});
    } catch (error) {
      sdkStatsError = describeError(error);
    }
    const rawStatsCandidates: Array<Record<string, unknown>> = [];
    for (const [method, path] of [
      ["GET", "/api/experimental/session/stats"],
      ["GET", `/api/session/${readSession.id}/stats`],
      ["GET", `/api/session/stats?sessionID=${readSession.id}`],
      ["GET", "/api/stats"],
    ] as const) {
      const res = await rawJson(path, { method });
      rawStatsCandidates.push({
        method,
        path,
        status: res.status,
        bodyPreview: res.text.slice(0, 300),
      });
    }
    const readSessionResult = {
      sessionId: readSession.id,
      outcome: readFinal.outcome,
      cost: readFinal.cost,
      tokens: readFinal.tokens,
      elapsedMs: Date.now() - readStartAt,
      ...readSummarized,
      toolResult: mockProvider.requests.at(-1)?.toolResult,
      mockRequests: mockProvider.requests.map((r) => ({
        index: r.index,
        mode: r.mode,
        sawToolResult: r.sawToolResult,
        aborted: r.aborted,
        completed: r.completed,
      })),
      sdkStats: { ok: sdkStatsError === undefined, result: sdkStatsResult, error: sdkStatsError },
      rawStatsCandidates,
    };
    log(
      "cost",
      `outcome=${readFinal.outcome} cost=${readFinal.cost} tokens=${JSON.stringify(readFinal.tokens)} sdkStats=${sdkStatsError ? "error" : "ok"}`,
    );

    // ---------- 4) 自定义 agent 与会话级 permissions ----------
    const permissions: Record<string, unknown> = {};
    const runScenario = async (
      name: string,
      input: {
        agent: string;
        permissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>;
        updatePermissions?: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>;
        prompt: string;
        expectFile?: string;
      },
    ) => {
      const beforeIndex = mockProvider!.requests.length;
      if (input.expectFile && !input.expectFile.endsWith("/README.md")) {
        await rm(input.expectFile, { force: true });
      }
      let sessionId = "";
      let outcome: string | undefined;
      let error: unknown;
      let permissionsFromCreate: unknown;
      let permissionsFromFinal: unknown;
      let updateError: unknown;
      try {
        const created = await client.session.create({
          title: `probe-${name}`,
          agent: input.agent,
          model: { providerID: "mock", id: "mock-model" },
          location: { directory: "/workspace" },
          ...(input.permissions ? { permissions: input.permissions } : {}),
        });
        sessionId = created.id;
        permissionsFromCreate = created.permissions;
        if (input.updatePermissions) {
          try {
            await client.session.update({
              sessionID: sessionId,
              permissions: input.updatePermissions,
            });
          } catch (caught) {
            updateError = describeError(caught);
          }
        }
        await client.session.prompt({ sessionID: sessionId, text: input.prompt });
        const final = await awaitOutcome(client, sessionId, timeoutMs);
        outcome = final.outcome;
        permissionsFromFinal = final.permissions;
      } catch (caught) {
        error = describeError(caught);
      }
      const messages = sessionId
        ? summarizeMessages(
            (await client.message.list({ sessionID: sessionId })).data as Array<Record<string, any>>,
          )
        : { messageTypes: [], assistantContentTypes: [], assistantText: "", toolBlocksPreview: [] };
      const newRequests = mockProvider!.requests.slice(beforeIndex).map((r) => ({
        index: r.index,
        mode: r.mode,
        sawToolResult: r.sawToolResult,
        toolResult: r.toolResult?.slice(0, 300),
        aborted: r.aborted,
        completed: r.completed,
      }));
      const fileExists = input.expectFile ? existsSync(input.expectFile) : null;
      return {
        sessionId,
        outcome,
        error,
        permissionsFromCreate,
        permissionsFromFinal,
        updateError,
        ...messages,
        newRequests,
        expectFile: input.expectFile ?? null,
        fileExists,
      };
    };
    permissions.agentRead = await runScenario("agent-read", {
      agent: "gh-readonly",
      prompt: "READ_TEST Read README.md and reply marker.",
    });
    permissions.agentWriteDenied = await runScenario("agent-write-denied", {
      agent: "gh-readonly",
      prompt: "WRITE_TEST write the file.",
      expectFile: join(workspace, "agent-out.txt"),
    });
    permissions.agentShellDenied = await runScenario("agent-shell-denied", {
      agent: "gh-readonly",
      prompt: "SHELL_TEST run the shell command.",
      expectFile: join(workspace, "shell-out.txt"),
    });
    permissions.agentEditDenyOnly = await runScenario("agent-edit-deny-only", {
      agent: "gh-edit-deny-only",
      prompt: "WRITE_TEST write the file.",
      expectFile: join(workspace, "agent-out.txt"),
    });
    permissions.agentWriteDenyOnly = await runScenario("agent-write-deny-only", {
      agent: "gh-write-deny-only",
      prompt: "WRITE_TEST write the file.",
      expectFile: join(workspace, "agent-out.txt"),
    });
    permissions.sessionDenyWriteActionOnBuild = await runScenario("session-deny-write-action-create", {
      agent: "build",
      permissions: [{ action: "write", resource: "*", effect: "deny" }],
      prompt: "WRITE_TEST write the file.",
      expectFile: join(workspace, "agent-out.txt"),
    });
    permissions.sessionDenyEditActionOnBuild = await runScenario("session-deny-edit-action-create", {
      agent: "build",
      permissions: [{ action: "edit", resource: "*", effect: "deny" }],
      prompt: "WRITE_TEST write the file.",
      expectFile: join(workspace, "agent-out.txt"),
    });
    permissions.sessionUpdateDenyEditOnBuild = await runScenario("session-deny-edit-update", {
      agent: "build",
      updatePermissions: [{ action: "edit", resource: "*", effect: "deny" }],
      prompt: "WRITE_TEST write the file.",
      expectFile: join(workspace, "agent-out.txt"),
    });
    permissions.sessionDenyReadOnBuild = await runScenario("session-deny-read-create", {
      agent: "build",
      permissions: [{ action: "read", resource: "*", effect: "deny" }],
      prompt: "READ_TEST Read README.md and reply marker.",
    });
    permissions.sessionUpdateDenyReadOnBuild = await runScenario("session-deny-read-update", {
      agent: "build",
      updatePermissions: [{ action: "read", resource: "*", effect: "deny" }],
      prompt: "READ_TEST Read README.md and reply marker.",
    });
    permissions.sessionAllowEditOverrideCreate = await runScenario("session-allow-edit-override-create", {
      agent: "gh-edit-deny-only",
      permissions: [{ action: "edit", resource: "*", effect: "allow" }],
      prompt: "WRITE_TEST write the file.",
      expectFile: join(workspace, "agent-out.txt"),
    });
    permissions.sessionAllowEditOverrideUpdate = await runScenario("session-allow-edit-override-update", {
      agent: "gh-edit-deny-only",
      updatePermissions: [{ action: "edit", resource: "*", effect: "allow" }],
      prompt: "WRITE_TEST write the file.",
      expectFile: join(workspace, "agent-out.txt"),
    });
    for (const [name, result] of Object.entries(permissions)) {
      const r = result as Record<string, unknown>;
      log(
        "permissions",
        `${name}: outcome=${String(r.outcome)} fileExists=${String(r.fileExists)} text=${String(r.assistantText ?? "").slice(0, 120)}`,
      );
    }

    // ---------- 2) interrupt + wait ----------
    const slowSession = await client.session.create({
      title: "probe-slow",
      agent: "build",
      model: { providerID: "mock", id: "mock-model" },
      location: { directory: "/workspace" },
    });
    const slowRequestBefore = mockProvider.requests.length;
    await client.session.prompt({ sessionID: slowSession.id, text: "SLOW_TEST stream slowly." });
    const slowDeadline = Date.now() + 5000;
    while (
      mockProvider.requests.slice(slowRequestBefore).every((r) => r.mode !== "slow") &&
      Date.now() < slowDeadline
    ) {
      await sleep(50);
    }
    await sleep(350);
    const slowRequest = mockProvider.requests.slice(slowRequestBefore).find((r) => r.mode === "slow");

    let waitSettled = false;
    let waitResultValue: unknown;
    let waitError: unknown;
    const waitStartedAt = Date.now();
    const waitPromise = client.session
      .wait({ sessionID: slowSession.id })
      .then(() => {
        waitSettled = true;
        waitResultValue = { ok: true };
      })
      .catch((error) => {
        waitSettled = true;
        waitError = describeError(error);
      });
    await sleep(350);
    const waitPendingBeforeInterrupt = !waitSettled;
    const interruptStartedAt = Date.now();
    let interruptResult: unknown;
    let interruptError: unknown;
    try {
      interruptResult = await client.session.interrupt({ sessionID: slowSession.id });
    } catch (error) {
      interruptError = describeError(error);
    }
    const slowFinal = await awaitOutcome(client, slowSession.id, timeoutMs);
    await Promise.race([waitPromise, sleep(1500)]);
    const waitSettledAfter = waitSettled;
    const waitElapsedMs = Date.now() - waitStartedAt;
    const slowMessages = summarizeMessages(
      (await client.message.list({ sessionID: slowSession.id })).data as Array<Record<string, any>>,
    );
    const slowRequests = mockProvider.requests.slice(slowRequestBefore).map((r) => ({
      index: r.index,
      mode: r.mode,
      aborted: r.aborted,
      completed: r.completed,
      durationMs: (r.endedAt ?? Date.now()) - r.startedAt,
    }));
    const rawWaitCandidates: Array<Record<string, unknown>> = [];
    for (const [method, path] of [
      ["POST", `/api/experimental/session/${slowSession.id}/wait`],
      ["GET", `/api/experimental/session/${slowSession.id}/wait`],
      ["POST", `/api/session/${slowSession.id}/wait`],
      ["GET", `/api/session/${slowSession.id}/wait`],
      ["POST", `/api/experimental/session/${slowSession.id}/interrupt`],
    ] as const) {
      const res = await Promise.race([
        rawJson(path, { method, ...(method === "POST" ? { body: "{}" } : {}) }),
        sleep(1500).then(() => ({ status: -1, text: "timeout", json: undefined })),
      ]);
      rawWaitCandidates.push({
        method,
        path,
        status: res.status,
        bodyPreview: res.text.slice(0, 200),
      });
    }
    await sleep(300);
    const abortObserved = mockProvider.requests
      .slice(slowRequestBefore)
      .some((r) => r.aborted === true);
    const waitProbe = {
      sdkWaitDuringRunning: {
        path: `/api/experimental/session/:id/wait`,
        pendingBeforeInterrupt: waitPendingBeforeInterrupt,
        settledAfterInterrupt: waitSettledAfter,
        resolved: waitResultValue,
        error: waitError,
        elapsedMs: waitElapsedMs,
      },
      rawCandidates: rawWaitCandidates,
    };
    const interruptProbe = {
      sessionId: slowSession.id,
      slowRequestStarted: slowRequest !== undefined,
      interruptResult,
      interruptError,
      interruptElapsedMs: Date.now() - interruptStartedAt,
      outcome: slowFinal.outcome,
      tokens: slowFinal.tokens,
      cost: slowFinal.cost,
      ...slowMessages,
      slowRequests,
      upstreamAbortObserved: abortObserved,
    };
    log(
      "interrupt",
      `waitPending=${waitPendingBeforeInterrupt} waitSettled=${waitSettledAfter} waitError=${waitError ? "yes" : "no"} interrupt=${JSON.stringify(interruptResult)} outcome=${slowFinal.outcome} aborted=${abortObserved}`,
    );

    // 停止事件订阅
    eventsAbort.abort();
    await Promise.race([eventsTask, sleep(500)]);
    const events = {
      total: eventTotal,
      activityCount: eventActivity,
      types: eventTypes,
      samples: eventSamples,
      keysByType: eventKeys,
      error: eventError,
    };
    log(
      "events",
      `total=${eventTotal} types=${Object.keys(eventTypes).join(",")} activity=${eventActivity} error=${eventError ? JSON.stringify(eventError) : "none"}`,
    );

    // ---------- 心跳：直接读取 /api/event 原始 SSE ----------
    const heartbeatAbort = new AbortController();
    const heartbeatStartedAt = Date.now();
    const heartbeatRes = await controlFetch("http://opencode.local/api/event", {
      headers,
      signal: heartbeatAbort.signal,
    });
    const contentType = heartbeatRes.headers.get("content-type");
    const chunks: Array<{ tMs: number; textPreview: string }> = [];
    let sawComment = false;
    const commentLines: string[] = [];
    if (heartbeatRes.body) {
      const reader = heartbeatRes.body.getReader();
      const decoder = new TextDecoder();
      while (Date.now() - heartbeatStartedAt < heartbeatMs) {
        const remaining = heartbeatMs - (Date.now() - heartbeatStartedAt);
        const read = await Promise.race([
          reader.read(),
          sleep(remaining).then(() => ({ done: true as const, value: undefined })),
        ]);
        if (read.done) break;
        const text = decoder.decode(read.value, { stream: true });
        chunks.push({ tMs: Date.now() - heartbeatStartedAt, textPreview: text.slice(0, 260) });
        for (const line of text.split(/\r?\n/)) {
          if (line.startsWith(":")) {
            sawComment = true;
            if (commentLines.length < 10) commentLines.push(line.slice(0, 120));
          }
        }
      }
      await reader.cancel().catch(() => {});
    }
    heartbeatAbort.abort();
    const heartbeatProbe = {
      status: heartbeatRes.status,
      contentType,
      durationMs: Date.now() - heartbeatStartedAt,
      chunkCount: chunks.length,
      chunks,
      sawComment,
      commentLines,
    };
    log(
      "heartbeat",
      `status=${heartbeatProbe.status} durationMs=${heartbeatProbe.durationMs} chunks=${chunks.length} sawComment=${sawComment} first=${chunks[0]?.textPreview?.slice(0, 120) ?? ""}`,
    );

    // ---------- SSE 断线/重连行为 ----------
    // promise client 的 event.subscribe 使用共享多路复用器（make7），无自动重连；
    // 这里用一个全新 client 建立连接，SIGKILL 控制桥制造传输中断，观察错误与手动重订阅。
    interface EventSubState {
      events: string[];
      error: unknown;
      settled: boolean;
      firstEventDelayMs: number | null;
      done: Promise<void>;
      stop(): Promise<void>;
    }
    const openEventSubscription = async (waitMs: number): Promise<EventSubState> => {
      const subClient = OpenCode.make({
        baseUrl: "http://opencode.local",
        fetch: controlFetch,
        headers,
      });
      const controller = new AbortController();
      let resolveDone: () => void = () => {};
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const startedAt = Date.now();
      const state: EventSubState = {
        events: [],
        error: undefined,
        settled: false,
        firstEventDelayMs: null,
        done,
        stop: async () => {
          controller.abort();
          await Promise.race([done, sleep(500)]);
        },
      };
      const task = (async () => {
        try {
          for await (const event of subClient.event.subscribe({ signal: controller.signal })) {
            const type = String((event as unknown as Record<string, unknown>).type ?? "unknown");
            state.events.push(type);
            if (state.firstEventDelayMs === null) state.firstEventDelayMs = Date.now() - startedAt;
          }
        } catch (error) {
          if (!controller.signal.aborted) state.error = describeError(error);
        } finally {
          state.settled = true;
          resolveDone();
        }
      })();
      void task;
      while (state.events.length === 0 && !state.settled && Date.now() - startedAt < waitMs) {
        await sleep(30);
      }
      return state;
    };

    const firstSubscriptionAttempts: Array<Record<string, unknown>> = [];
    let establishedSubscription: EventSubState | undefined;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const subscription = await openEventSubscription(2500);
      firstSubscriptionAttempts.push({
        attempt,
        firstEvent: subscription.events[0] ?? null,
        firstEventDelayMs: subscription.firstEventDelayMs,
        settled: subscription.settled,
        error: subscription.error ?? null,
      });
      if (subscription.events.length > 0) {
        establishedSubscription = subscription;
        break;
      }
      await subscription.stop();
    }

    const killScript = `const fs=require("fs");for(const name of fs.readdirSync("/proc")){if(!/^\\d+$/.test(name))continue;try{const cmd=fs.readFileSync("/proc/"+name+"/cmdline","utf8");if(cmd.includes("control-bridge.mjs")&&Number(name)!==process.pid)process.kill(Number(name),"SIGKILL");}catch{}}`;
    await runCommand("docker", ["exec", containerName, "node", "-e", killScript]);
    if (establishedSubscription) {
      await Promise.race([establishedSubscription.done, sleep(2000)]);
    } else {
      await sleep(500);
    }
    const eventsBeforeKill = establishedSubscription?.events.length ?? 0;
    const settledAfterKill = establishedSubscription?.settled ?? null;
    const errorAfterKill = establishedSubscription?.error ?? null;
    await sleep(400);
    const autoReconnected = establishedSubscription
      ? establishedSubscription.events.length > eventsBeforeKill
      : false;

    // 手动重启控制桥后，重新建立订阅应恢复（新的连接，不是旧迭代器自动重连）。
    await runCommand("docker", [
      "exec",
      "-d",
      containerName,
      "node",
      "/opt/ghw/control-bridge.mjs",
      "/run/ghw/control.sock",
      "127.0.0.1",
      "4096",
    ]);
    let bridgeRestored = false;
    const restoreDeadline = Date.now() + 4000;
    while (Date.now() < restoreDeadline) {
      try {
        const res = await controlFetch(
          "http://opencode.local/api/location?location[directory]=/workspace",
          { headers },
        );
        if (res.status === 200) {
          await res.text();
          bridgeRestored = true;
          break;
        }
      } catch {
        // 等待新桥就绪。
      }
      await sleep(100);
    }
    const resubscribeAttempts: Array<Record<string, unknown>> = [];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const subscription = await openEventSubscription(2500);
      resubscribeAttempts.push({
        attempt,
        firstEvent: subscription.events[0] ?? null,
        firstEventDelayMs: subscription.firstEventDelayMs,
        settled: subscription.settled,
        error: subscription.error ?? null,
      });
      await subscription.stop();
      if (subscription.events.length > 0) break;
    }
    const reconnectProbe = {
      firstSubscriptionAttempts,
      eventsBeforeKill,
      settledAfterKill,
      errorAfterKill,
      autoReconnected,
      bridgeRestored,
      resubscribeAttempts,
    };
    log(
      "reconnect",
      `firstAttempts=${firstSubscriptionAttempts.map((a) => `${a.attempt}:${a.firstEvent ?? "null"}@${a.firstEventDelayMs ?? "-"}ms`).join(",")} settledAfterKill=${settledAfterKill} error=${errorAfterKill ? "yes" : "no"} autoReconnected=${autoReconnected} bridgeRestored=${bridgeRestored} resubAttempts=${resubscribeAttempts.map((a) => `${a.attempt}:${a.firstEvent ?? "null"}@${a.firstEventDelayMs ?? "-"}ms`).join(",")}`,
    );

    // 清理容器
    const rmResult = await runCommand("docker", ["rm", "-f", containerName]);
    containerStarted = false;
    const inspect = await runCommand("docker", ["container", "inspect", containerName]);
    cleanup.containerRemoved = rmResult.code === 0 && inspect.code !== 0;
    await rm(tmpRoot, { recursive: true, force: true });
    cleanup.tempRootRemoved = !existsSync(tmpRoot);

    return {
      timings: { totalMs: Date.now() - totalStartedAt, containerStartMs, readyMs },
      providerProbe,
      agents,
      events,
      readSession: readSessionResult,
      waitProbe,
      interruptProbe,
      permissionProbe: permissions,
      heartbeatProbe,
      reconnectProbe,
      cleanup,
    };
  } finally {
    if (containerStarted) await runCommand("docker", ["rm", "-f", containerName]);
    if (modelServer) {
      try {
        await modelServer.stop(true);
      } catch {
        // 忽略。
      }
    }
    await mockProvider?.stop().catch(() => {});
    if (!cleanup.tempRootRemoved) await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}
