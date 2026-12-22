import { execFileSync } from "node:child_process";

/**
 * 从 git remote 探测当前项目的 GitHub 仓库。
 * 支持 https / ssh / git 协议与 `git@github.com:owner/repo.git` 简写。
 */
export function parseGitHubRepo(remoteUrl: string): string | null {
  const url = remoteUrl.trim();
  if (!url) return null;

  const scp = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  if (scp) return `${scp[1]}/${scp[2]}`;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== "github.com") return null;
  if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0];
  const name = parts[1]!.replace(/\.git$/, "");
  if (!owner || !name) return null;
  return `${owner}/${name}`;
}

/** 读取目录的 git remote；优先 origin，其次任意指向 github.com 的 remote。 */
export function detectGitHubRepo(directory: string): string | null {
  let output: string;
  try {
    output = execFileSync("git", ["-C", directory, "remote", "-v"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }

  let fallback: string | null = null;
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
    if (!match) continue;
    const [, name, url] = match;
    const repo = parseGitHubRepo(url!);
    if (!repo) continue;
    if (name === "origin") return repo;
    fallback ??= repo;
  }
  return fallback;
}
