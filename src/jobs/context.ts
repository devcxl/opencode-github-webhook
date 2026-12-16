/**
 * job 运行所需的一切：一张表，一处构造。
 *
 * 三个 handler（review / triage / ready）此前各有一个 15–18 字段的 deps 接口，宿主为此写了三份几乎相同的
 * 闭包；同一件事（在哪儿开工作树、目录怎么准备、测试怎么跑）被描述了三遍。现在它是一份形状：
 * 上层的 `createJobHandlers` 构造它一次，handler 只声明自己用哪几项。
 */
import type { StoreDatabase } from "../store/migrations.ts";
import type { Config } from "../config.ts";
import type { GitHubClient } from "../github/client.ts";
import type { WriteQueue } from "../github/writeQueue.ts";
import type { Logger } from "../log.ts";
import type { ModelRef } from "../session/runtime.ts";
import type { BaseWorkspace, Workspace } from "../workspace/provision.ts";
import type { TestRunResult } from "../workspace/test-run.ts";
import type { BotSessionRuntime } from "../session/runtime.ts";
import type { Publisher } from "./publish.ts";

/** review 会话需要的隔离工作树：检出 PR head，并落盘 diff。 */
export interface ReviewWorkspaceRequest {
  repo: string;
  prNumber: number;
  baseRef: string;
  jobId: string;
  localPath?: string;
  remoteUrl?: string;
  token: string;
}

/** ready/implement 会话需要的工作树：在 base tip 上开分支（或 detached）。 */
export interface BaseWorkspaceRequest {
  repo: string;
  baseRef: string;
  jobId: string;
  createBranch?: string;
  localPath?: string;
  remoteUrl?: string;
}

/**
 * 工作区与执行环境：job 的副作用边界。
 *
 * - `review` / `base` 供应隔离工作树，`remove` 回收；
 * - `scratch` 供应纯文本会话目录（triage 与分类不需要仓库代码）；
 * - `runTests` 跑仓库自己的测试命令 —— 环境必须已脱敏，绝不能看到插件凭证。
 */
export interface WorkspaceProvider {
  review(request: ReviewWorkspaceRequest): Promise<Workspace>;
  base(request: BaseWorkspaceRequest): Promise<BaseWorkspace>;
  remove(workspace: Workspace | BaseWorkspace, logger: Logger): Promise<void>;
  scratch(repo: string): Promise<string>;
  runTests(input: { command: string; cwd: string }): Promise<TestRunResult>;
}

/** 一次 job 能拿到的全部协作者。 */
export interface JobDeps {
  config: Config;
  github: GitHubClient;
  writes: WriteQueue;
  runtime: BotSessionRuntime;
  publisher: Publisher;
  workspace: WorkspaceProvider;
  /** 推分支用的 GitHub token（只交给 workspace 层，不进 prompt / 日志）。 */
  gitToken: string;
  /** 覆盖模型；缺省由 agent 自身的配置决定。 */
  model?: ModelRef;
  now?: () => number;
}

/** handler 每次运行拿到的进程级上下文；与 job 无关的部分（db/logger）由循环层提供。 */
export interface JobRunContext {
  db: StoreDatabase;
  logger: Logger;
}

/** 回收工作区并吞掉清理失败：清理失败只记 warn，不该覆盖作业的真实结果。 */
export async function cleanupWorkspace(
  deps: JobDeps,
  workspace: Workspace | BaseWorkspace,
  logger: Logger,
): Promise<void> {
  await deps.workspace.remove(workspace, logger).catch((error: unknown) => {
    logger.warn("作业：worktree 清理失败", { path: workspace.path, error });
  });
}
