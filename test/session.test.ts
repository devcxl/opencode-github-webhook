import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateConfig } from "../src/config.ts";
import { createLogger } from "../src/log.ts";
import { createSessionTarget, type SessionContext } from "../src/session.ts";
import { tempDir } from "./helpers.ts";

const logger = createLogger({ level: "error", write: () => {} });

function fakeContext(options: {
  existing?: string[];
  createId?: string;
  promptError?: (sessionID: string) => Error | undefined;
  getFailsAfterPrompt?: boolean;
} = {}) {
  const existing = new Set(options.existing ?? []);
  const created: Record<string, unknown>[] = [];
  const prompts: { sessionID: string; text: string }[] = [];
  let promptCalled = false;
  const ctx: SessionContext = {
    session: {
      async get({ sessionID }) {
        if (options.getFailsAfterPrompt && promptCalled) throw new Error("not found");
        if (!existing.has(sessionID)) throw new Error("not found");
        return { id: sessionID };
      },
      async create(input) {
        created.push(input);
        const id = options.createId ?? "ses_new";
        existing.add(id);
        return { id };
      },
      async prompt(input) {
        prompts.push(input);
        const error = options.promptError?.(input.sessionID);
        promptCalled = true;
        if (error) throw error;
        return {};
      },
    },
  };
  return { ctx, created, prompts };
}

describe("session target", () => {
  test("uses the configured fixed session when it exists", async () => {
    const { ctx, created, prompts } = fakeContext({ existing: ["ses_fixed"] });
    const target = createSessionTarget({
      config: validateConfig({ session: { id: "ses_fixed" } }),
      ctx,
      logger,
      defaultDirectory: "/tmp/project",
      statePath: join(tempDir(), "sessions.json"),
    });
    const result = await target.send("hello");
    expect(result).toEqual({ sessionID: "ses_fixed", created: false });
    expect(prompts).toEqual([{ sessionID: "ses_fixed", text: "hello" }]);
    expect(created).toHaveLength(0);
  });

  test("creates a new session when the fixed id is missing, remembers it, and reuses it after restart", async () => {
    const statePath = join(tempDir(), "sessions.json");
    const first = fakeContext({ createId: "ses_created" });
    const target = createSessionTarget({
      config: validateConfig({ session: { id: "ses_missing", agent: "build", model: "p/m", title: "通知" } }),
      ctx: first.ctx,
      logger,
      defaultDirectory: "/tmp/project",
      statePath,
    });
    const result = await target.send("one");
    expect(result).toEqual({ sessionID: "ses_created", created: true });
    expect(first.created[0]).toMatchObject({
      title: "通知",
      agent: "build",
      model: { providerID: "p", id: "m" },
      location: { directory: "/tmp/project" },
    });
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual({ sessionID: "ses_created" });

    // 模拟重启：固定 id 仍不存在，但状态文件里的 session 还在，应复用它。
    const second = fakeContext({ existing: ["ses_created"], createId: "ses_other" });
    const restarted = createSessionTarget({
      config: validateConfig({ session: { id: "ses_missing" } }),
      ctx: second.ctx,
      logger,
      defaultDirectory: "/tmp/project",
      statePath,
    });
    const again = await restarted.send("two");
    expect(again).toEqual({ sessionID: "ses_created", created: false });
    expect(second.created).toHaveLength(0);
  });

  test("creates on first event when no session id is configured", async () => {
    const statePath = join(tempDir(), "sessions.json");
    const { ctx, created } = fakeContext({ createId: "ses_auto" });
    const target = createSessionTarget({
      config: validateConfig({ session: { directory: "/tmp/custom" } }),
      ctx,
      logger,
      defaultDirectory: "/tmp/project",
      statePath,
    });
    const result = await target.send("hi");
    expect(result).toEqual({ sessionID: "ses_auto", created: true });
    expect(created[0]).toMatchObject({ agent: "build", location: { directory: "/tmp/custom" } });
    expect(existsSync(statePath)).toBe(true);
  });

  test("falls back to creating a session if the fixed one disappears before prompt", async () => {
    const { ctx, created, prompts } = fakeContext({
      existing: ["ses_fixed"],
      createId: "ses_new",
      promptError: (id) => (id === "ses_fixed" ? new Error("gone") : undefined),
      getFailsAfterPrompt: true,
    });
    const target = createSessionTarget({
      config: validateConfig({ session: { id: "ses_fixed" } }),
      ctx,
      logger,
      defaultDirectory: "/tmp/project",
      statePath: join(tempDir(), "sessions.json"),
    });
    const result = await target.send("hi");
    expect(result).toEqual({ sessionID: "ses_new", created: true });
    expect(created).toHaveLength(1);
    expect(prompts.map((p) => p.sessionID)).toEqual(["ses_fixed", "ses_new"]);
  });

  test("rejects a malformed model string", async () => {
    const { ctx } = fakeContext();
    const target = createSessionTarget({
      config: validateConfig({ session: { model: "missing-slash" } }),
      ctx,
      logger,
      defaultDirectory: "/tmp/project",
      statePath: join(tempDir(), "sessions.json"),
    });
    await expect(target.send("hi")).rejects.toThrow(/providerID\/id/);
  });
});
