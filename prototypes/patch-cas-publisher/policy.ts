/**
 * 补丁策略校验：只看补丁内容与（应用后的）git 树元数据，不信任沙箱里的任何输出。
 * 所有拒绝都带一个稳定的 reason，便于测试与后续落库（如 protected-path）。
 */

export class PatchRejected extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "PatchRejected";
  }
}

export interface PatchPolicy {
  /** 显式放行的受保护路径（精确路径，或以 `/**` 结尾的目录前缀）。默认空 = fail closed。 */
  allowedProtectedPaths?: string[];
}

export const DEFAULT_PROTECTED_PATTERNS = [
  ".github/workflows/**",
  ".github/actions/**",
  ".gitmodules",
  ".gitattributes",
] as const;

const ALLOWED_MODES = new Set(["100644", "100755"]);

function reasonForMode(mode: string): string {
  if (mode === "120000") return "symlink";
  if (mode === "160000") return "submodule";
  return "unsupported-mode";
}

export function validatePath(rawPath: string, context: string): string {
  if (rawPath.length === 0) {
    throw new PatchRejected("invalid-path", `${context}: empty path`);
  }
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new PatchRejected("invalid-path", `${context}: control character in path`);
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawPath)) {
    throw new PatchRejected("absolute-path", `${context}: absolute path ${rawPath}`);
  }
  if (rawPath.includes("\\")) {
    throw new PatchRejected("invalid-path", `${context}: backslash in path ${rawPath}`);
  }
  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === ".") {
      throw new PatchRejected("invalid-path", `${context}: non-canonical path ${rawPath}`);
    }
    if (segment === "..") {
      throw new PatchRejected("path-traversal", `${context}: path traversal ${rawPath}`);
    }
    if (segment.toLowerCase() === ".git") {
      throw new PatchRejected("git-dir-path", `${context}: path into .git ${rawPath}`);
    }
  }
  return rawPath;
}

function matchesPattern(patterns: readonly string[], path: string): boolean {
  const lower = path.toLowerCase();
  for (const raw of patterns) {
    const pattern = raw.toLowerCase();
    if (pattern.endsWith("/**")) {
      const prefix = pattern.slice(0, -2); // 保留结尾的 /
      if (lower === pattern.slice(0, -3) || lower.startsWith(prefix)) return true;
    } else if (lower === pattern) {
      return true;
    }
  }
  return false;
}

export function isProtectedPath(path: string, policy: PatchPolicy = {}): boolean {
  if (matchesPattern(policy.allowedProtectedPaths ?? [], path)) return false;
  return matchesPattern(DEFAULT_PROTECTED_PATTERNS, path);
}

function validateMode(mode: string, context: string, path: string): void {
  if (ALLOWED_MODES.has(mode)) return;
  throw new PatchRejected(
    reasonForMode(mode),
    `${context}: mode ${mode} is not allowed for ${path}`,
  );
}

function validateProtected(path: string, policy: PatchPolicy, context: string): void {
  if (isProtectedPath(path, policy)) {
    throw new PatchRejected("protected-path", `${context}: protected path ${path}`);
  }
}

/** 解析 git C 风格引号路径（"a/..."）为 UTF-8 字符串。 */
function unquoteGitPath(token: string): string {
  if (!(token.startsWith('"') && token.endsWith('"'))) return token;
  const body = token.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = {
    a: 0x07,
    b: 0x08,
    f: 0x0c,
    n: 0x0a,
    r: 0x0d,
    t: 0x09,
    v: 0x0b,
    "\\": 0x5c,
    '"': 0x22,
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== "\\") {
      const encoded = Buffer.from(ch, "utf8");
      for (const b of encoded) bytes.push(b);
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) throw new PatchRejected("malformed-patch", "dangling escape in quoted path");
    if (next >= "0" && next <= "7") {
      const octal = body.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(octal)) {
        throw new PatchRejected("malformed-patch", "invalid octal escape in quoted path");
      }
      bytes.push(Number.parseInt(octal, 8));
      i += 3;
      continue;
    }
    const mapped = simple[next];
    if (mapped === undefined) {
      throw new PatchRejected("malformed-patch", `unsupported escape \\${next} in quoted path`);
    }
    bytes.push(mapped);
    i += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

function readQuotedToken(input: string, start: number): { value: string; end: number } {
  if (input[start] !== '"') throw new PatchRejected("malformed-patch", "expected quoted path");
  let i = start + 1;
  for (; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"') {
      return { value: unquoteGitPath(input.slice(start, i + 1)), end: i + 1 };
    }
  }
  throw new PatchRejected("malformed-patch", "unterminated quoted path");
}

function parseDiffGitHeader(line: string): { a: string; b: string } {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const first = readQuotedToken(rest, 0);
    let cursor = first.end;
    while (rest[cursor] === " ") cursor += 1;
    if (rest[cursor] !== '"') {
      throw new PatchRejected("malformed-patch", "diff --git expects two quoted paths");
    }
    const second = readQuotedToken(rest, cursor);
    return { a: first.value.slice(2), b: second.value.slice(2) };
  } else {
    if (!rest.startsWith("a/")) {
      throw new PatchRejected("malformed-patch", `diff --git missing a/ prefix: ${line.slice(0, 120)}`);
    }
    const inner = rest.slice(2);
    let split = -1;
    for (let i = 0; i < inner.length; i++) {
      if (inner.startsWith(" b/", i)) {
        const left = inner.slice(0, i);
        const right = inner.slice(i + 3);
        if (left === right) {
          split = i;
          break;
        }
      }
    }
    if (split < 0) {
      // 没有等长路径：可能是 rename/copy（交给后续 a!==b 判定为 unsupported-rename），否则拒绝
      split = inner.indexOf(" b/");
    }
    if (split < 0 || split === 0) {
      throw new PatchRejected("malformed-patch", `cannot parse diff --git header: ${line.slice(0, 120)}`);
    }
    return { a: inner.slice(0, split), b: inner.slice(split + 3) };
  }
}

function parseMarkerPath(rest: string): string | null {
  const trimmed = rest.trimEnd();
  if (trimmed === "/dev/null") return null;
  let token: string;
  if (trimmed.startsWith('"')) {
    token = readQuotedToken(trimmed, 0).value;
  } else {
    token = trimmed;
  }
  const tab = token.indexOf("\t");
  if (tab >= 0) token = token.slice(0, tab);
  if (token.startsWith("a/") || token.startsWith("b/")) return token.slice(2);
  throw new PatchRejected("malformed-patch", `unexpected ---/+++ path: ${token.slice(0, 120)}`);
}

export interface PatchFile {
  path: string;
  oldMode?: string;
  newMode?: string;
  binary: boolean;
}

const MODE_PREFIXES = ["old mode ", "new mode ", "new file mode ", "deleted file mode "] as const;

/**
 * 解析并校验补丁。只接受本仓库提取参数产出的形态：
 * - 不允许 rename/copy（提取端用 --no-renames）；
 * - 不允许 symlink(120000) / submodule(160000) / 其他非普通文件 mode；
 * - 不允许 `..`、绝对路径、.git 内路径、反斜杠路径；
 * - 不允许修改受保护路径（默认 fail closed）。
 */
export function validatePatch(patch: Buffer | string, policy: PatchPolicy = {}): PatchFile[] {
  const text = Buffer.isBuffer(patch) ? patch.toString("utf8") : patch;
  if (text.length === 0) throw new PatchRejected("empty-patch", "patch is empty");
  const lines = text.split("\n");
  const files: PatchFile[] = [];

  let current: PatchFile | null = null;
  let currentHeaderA: string | null = null;
  let seenMinus: string | null = null;
  let seenPlus: string | null = null;
  let state: "none" | "header" | "body" = "none";

  const finishSection = () => {
    if (!current) return;
    validatePath(current.path, "patch");
    validateProtected(current.path, policy, "patch");
    if (current.oldMode && current.oldMode !== "000000") {
      validateMode(current.oldMode, "patch old mode", current.path);
    }
    if (current.newMode && current.newMode !== "000000") {
      validateMode(current.newMode, "patch new mode", current.path);
    }
    files.push(current);
  };

  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("diff --git ")) {
      finishSection();
      const { a, b } = parseDiffGitHeader(line);
      if (a !== b) {
        throw new PatchRejected(
          "unsupported-rename",
          `patch renames/copies paths (${a} -> ${b})`,
        );
      }
      validatePath(a, "patch");
      validatePath(b, "patch");
      current = { path: a, binary: false };
      currentHeaderA = a;
      seenMinus = null;
      seenPlus = null;
      state = "header";
      continue;
    }
    if (!current) {
      if (line.trim() === "") continue;
      throw new PatchRejected("malformed-patch", `content before first diff --git: ${line.slice(0, 120)}`);
    }
    if (state === "body") continue;
    if (state !== "header") continue;

    if (line.startsWith("@@")) {
      state = "body";
      continue;
    }
    if (line === "GIT binary patch") {
      current.binary = true;
      state = "body";
      continue;
    }
    if (line.startsWith("Binary files ")) {
      current.binary = true;
      continue;
    }
    if (
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("dissimilarity index ")
    ) {
      throw new PatchRejected("unsupported-rename", `rename/copy metadata is not allowed (${current.path})`);
    }
    if (line.startsWith("--- ")) {
      seenMinus = parseMarkerPath(line.slice(4));
      continue;
    }
    if (line.startsWith("+++ ")) {
      seenPlus = parseMarkerPath(line.slice(4));
      if (seenMinus !== null && seenMinus !== current.path) {
        throw new PatchRejected("path-mismatch", `--- path ${seenMinus} does not match header ${current.path}`);
      }
      if (seenPlus !== null && seenPlus !== current.path) {
        throw new PatchRejected("path-mismatch", `+++ path ${seenPlus} does not match header ${current.path}`);
      }
      continue;
    }
    const modePrefix = MODE_PREFIXES.find((prefix) => line.startsWith(prefix));
    if (modePrefix) {
      const mode = line.slice(modePrefix.length).trim();
      if (!/^\d{6}$/.test(mode)) {
        throw new PatchRejected("malformed-patch", `invalid mode line: ${line.slice(0, 120)}`);
      }
      if (modePrefix === "new mode " || modePrefix === "new file mode ") {
        current.newMode = mode;
      } else {
        current.oldMode = mode;
      }
      validateMode(mode, "patch mode", current.path);
      continue;
    }
    if (line.startsWith("index ")) continue;
    if (line === "" || line === "\\ No newline at end of file") continue;
    throw new PatchRejected("malformed-patch", `unrecognized header line: ${line.slice(0, 120)}`);
  }
  if (state === "none" && !current) {
    throw new PatchRejected("empty-patch", "patch has no file sections");
  }
  finishSection();
  if (files.length === 0) throw new PatchRejected("empty-patch", "patch has no file sections");
  void currentHeaderA;
  return files;
}

export interface RawTreeEntry {
  oldMode: string;
  newMode: string;
  status: string;
  path: string;
}

/** 解析 `git diff --raw -z --no-renames` 输出。 */
export function parseRawDiff(buffer: Buffer): RawTreeEntry[] {
  const parts = buffer.toString("utf8").split("\u0000");
  const entries: RawTreeEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const meta = parts[i];
    if (!meta) continue;
    if (!meta.startsWith(":")) {
      throw new PatchRejected("malformed-patch", `unexpected raw diff record: ${meta.slice(0, 80)}`);
    }
    const fields = meta.slice(1).split(" ");
    const path = parts[i + 1];
    if (fields.length < 5 || path === undefined) {
      throw new PatchRejected("malformed-patch", "truncated raw diff record");
    }
    i += 1;
    entries.push({
      oldMode: fields[0]!,
      newMode: fields[1]!,
      status: fields[4]!,
      path,
    });
  }
  return entries;
}

/** 校验应用补丁后的真实树（git 自己解析的结果，独立于补丁解析器）。 */
export function validateTreeEntries(entries: RawTreeEntry[], policy: PatchPolicy = {}): void {
  for (const entry of entries) {
    validatePath(entry.path, "tree");
    validateProtected(entry.path, policy, "tree");
    const status = entry.status.charAt(0);
    if (status === "T") {
      throw new PatchRejected("unsupported-mode", `tree: type change not allowed for ${entry.path}`);
    }
    if (!["A", "M", "D"].includes(status)) {
      throw new PatchRejected("unsupported-rename", `tree: unsupported status ${entry.status} for ${entry.path}`);
    }
    if (entry.oldMode !== "000000") validateMode(entry.oldMode, "tree old mode", entry.path);
    if (entry.newMode !== "000000") validateMode(entry.newMode, "tree new mode", entry.path);
  }
}
