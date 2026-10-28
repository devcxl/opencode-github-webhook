import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * 纯文本会话跑在哪里：一个按仓库稳定复用的 scratch 目录，不是 git worktree。
 */

/** 按仓库给出 scratch 目录的提供者。 */
export type ScratchDirProvider = (input: { repo: string }) => Promise<string>;

/**
 * triage 会话不需要仓库代码，所以跑在一个与仓库代码无关的目录里，而不是 git worktree
 * （design §7 W2）。
 *
 * 目录按仓库划分、刻意长期存活：每个 job 一个新目录意味着每个 job 一个新 opencode location，
 * 也就是多一个插件实例来抢监听端口（M2 验收时实测到了）。目录里放一份说明，谁捡到都看得懂。
 */
export function scratchPath(root: string, repo: string): string {
  return join(root, repo.replace("/", "__"));
}

/** 建出目录并写入用途说明；重复调用是幂等的。 */
export async function prepareScratchDir(path: string, note: string): Promise<string> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "README.txt"), `${note}\n`, "utf8");
  return path;
}
