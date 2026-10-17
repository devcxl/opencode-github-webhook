import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Where a text-only session runs: a stable per-repository scratch directory, not a worktree. */
export type ScratchDirProvider = (input: { repo: string }) => Promise<string>;

/**
 * Triage sessions need no repository code, so they run in a throwaway directory instead of a git
 * worktree (design §7 W2).
 *
 * The directory is per repository and deliberately long lived: a fresh directory per job would mean
 * a fresh opencode location per job, i.e. one more plugin instance racing for the listen port
 * (observed live during the M2 acceptance). A note file explains the directory to whoever finds it.
 */
export function scratchPath(root: string, repo: string): string {
  return join(root, repo.replace("/", "__"));
}

export async function prepareScratchDir(path: string, note: string): Promise<string> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "README.txt"), `${note}\n`, "utf8");
  return path;
}
