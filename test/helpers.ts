import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The environment keeps /tmp/opencode for scratch work; fall back to the system tmp dir. */
export function scratchRoot(): string {
  return existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
}

export function tempDir(prefix = "ghw-test-"): string {
  return mkdtempSync(join(scratchRoot(), prefix));
}

export function tempDbPath(): string {
  return join(tempDir(), "ghw.db");
}
