/**
 * Inline review comments are addressed by file + line + side (GitHub accepts `line`/`side`
 * directly; the legacy `position` field is not used). GitHub rejects a comment on a line that is
 * not part of the diff, so we compute the commentable line numbers from the patch first and
 * degrade anything that does not fit (design §5.4).
 */

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * New-file line numbers that appear inside the patch hunks (added lines and context lines).
 * These are exactly the lines a RIGHT-side review comment may target.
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
    if (raw === "") continue; // trailing newline artifact: not a real line
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    if (raw.startsWith("-")) continue; // removed line: only exists on the old side

    lines.add(newLine);
    newLine += 1;
  }
  return lines;
}

/** Compact "1-3, 7, 9-12" rendering of a line set, used to tell the agent which lines are valid. */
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

export interface CommentLocation {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
}

export interface LocateResult<T extends CommentLocation> {
  located: T[];
  dropped: T[];
}

/** Keep only the comments that can actually be attached to the diff. */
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
