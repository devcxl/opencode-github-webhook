import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

export class CasError extends Error {
  constructor(
    readonly reason: "cas-invalid-digest" | "cas-missing" | "cas-corrupt" | "cas-io",
    message: string,
  ) {
    super(message);
    this.name = "CasError";
  }
}

export interface CasEntry {
  digest: string;
  size: number;
  path: string;
  /** true = 本次新写入；false = 已存在且哈希一致（内容寻址去重）。 */
  created: boolean;
}

const DIGEST_RE = /^[0-9a-f]{64}$/;

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function isValidDigest(digest: string): boolean {
  return DIGEST_RE.test(digest);
}

/** `<casRoot>/sha256/<digest>`，与 redesign §10 的布局一致。 */
export function casPath(casRoot: string, digest: string): string {
  if (!isValidDigest(digest)) {
    throw new CasError("cas-invalid-digest", `invalid cas digest: ${digest.slice(0, 80)}`);
  }
  return join(casRoot, "sha256", digest);
}

/**
 * 写入 CAS：先写同目录临时文件（0600）→ fsync → 原子 rename → fsync 目录。
 * 中断时不会留下半截的最终文件；同名制品已存在且哈希一致则复用。
 */
export async function writeCas(casRoot: string, data: Uint8Array): Promise<CasEntry> {
  const digest = sha256Hex(data);
  const dir = join(casRoot, "sha256");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = casPath(casRoot, digest);

  const existing = await readFile(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (existing) {
    if (sha256Hex(existing) === digest) {
      return { digest, size: existing.length, path: target, created: false };
    }
    // 目标已损坏：仅原型策略，直接原子覆盖为正确内容
  }

  const tmp = join(dir, `.tmp-${digest}-${randomUUID()}`);
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.chmod(0o600);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  // 尽力 fsync 目录，确保 rename 持久化
  try {
    const dirHandle = await open(dir, fsConstants.O_RDONLY);
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // 某些文件系统不支持目录 fsync，不视为失败
  }
  await chmod(target, 0o600).catch(() => {});
  return { digest, size: data.length, path: target, created: true };
}

/** 按 digest 读取并校验内容哈希；缺失/损坏都拒绝。 */
export async function readCas(casRoot: string, digest: string): Promise<Buffer> {
  const target = casPath(casRoot, digest);
  let info;
  try {
    info = await stat(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new CasError("cas-missing", `cas artifact missing: ${digest}`);
    throw new CasError("cas-io", `cas stat failed: ${String(code)}`);
  }
  if (!info.isFile()) throw new CasError("cas-corrupt", `cas artifact is not a regular file: ${digest}`);
  const data = await readFile(target);
  const actual = sha256Hex(data);
  if (actual !== digest) {
    throw new CasError("cas-corrupt", `cas digest mismatch: expected ${digest}, got ${actual}`);
  }
  return data;
}
