/**
 * 行内评论按"文件 + 行号 + 侧"定位（GitHub 直接支持 `line`/`side`，旧版 `position` 字段不用）。
 * 落在 diff 之外的行会被 GitHub 拒绝，所以先从 patch 算出可评论行号，装不下的评论一律降级（design §5.4）。
 */

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * patch 各 hunk 内出现的新版本文件行号（新增行与上下文行）。
 * 这些正是 RIGHT 侧行内评论唯一能落下的行。
 */
export function commentableLines(patch: string | null | undefined): Set<number> {
  const lines = new Set<number>();
  if (!patch) return lines;

  let newLine = 0;
  let inHunk = false;
  for (const raw of patch.split("\n")) {
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      newLine = Number(header[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (raw === "") continue; // 尾部换行留下的空串：不是真实行
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    if (raw.startsWith("-")) continue; // 删除行：只存在于旧版本一侧

    lines.add(newLine);
    newLine += 1;
  }
  return lines;
}

/** 把行号集合压成 "1-3, 7, 9-12" 这种紧凑写法，用来告诉 agent 哪些行有效。 */
export function formatLineRanges(lines: ReadonlySet<number>): string {
  const sorted = [...lines].sort((a, b) => a - b);
  const parts: string[] = [];
  let start: number | null = null;
  let previous: number | null = null;

  for (const line of sorted) {
    if (start === null) {
      start = line;
    } else if (previous !== null && line !== previous + 1) {
      parts.push(start === previous ? `${start}` : `${start}-${previous}`);
      start = line;
    }
    previous = line;
  }
  if (start !== null && previous !== null) parts.push(start === previous ? `${start}` : `${start}-${previous}`);
  return parts.join(", ");
}

/** 一条行内评论的落点。side 这里只保留 RIGHT：LEFT 侧（旧版本行号）本插件不使用。 */
export interface CommentLocation {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
}

/** 定位结果：能贴到 diff 上的评论，与必须降级的评论。 */
export interface LocateResult<T extends CommentLocation> {
  located: T[];
  dropped: T[];
}

/** 只留下真正能贴到 diff 上的评论。 */
export function partitionCommentable<T extends CommentLocation>(
  comments: readonly T[],
  patches: Map<string, string | null | undefined>,
): LocateResult<T> {
  const cache = new Map<string, Set<number>>();
  const located: T[] = [];
  const dropped: T[] = [];

  for (const comment of comments) {
    if (comment.side !== "RIGHT") {
      dropped.push(comment);
      continue;
    }
    let lines = cache.get(comment.path);
    if (!lines) {
      lines = commentableLines(patches.get(comment.path));
      cache.set(comment.path, lines);
    }
    if (lines.has(comment.line)) located.push(comment);
    else dropped.push(comment);
  }

  return { located, dropped };
}
