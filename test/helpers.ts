import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 环境里 /tmp/opencode 专用于临时文件；没有它时退回系统 tmp 目录。 */
export function scratchRoot(): string {
  return existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
}

export function tempDir(prefix = "ghw-test-"): string {
  return mkdtempSync(join(scratchRoot(), prefix));
}
