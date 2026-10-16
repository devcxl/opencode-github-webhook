import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "../log.ts";
import type { GitHubClient } from "../github/client.ts";
import { listReviews, type ReviewSummary } from "../github/pulls.ts";

/** File name of the Markdown export of one reviewed pull request. */
export function exportPathFor(exportsRoot: string, repo: string, prNumber: number): string {
  return join(exportsRoot, `${repo.replace("/", "__")}#${prNumber}.md`);
}

export interface ExportReviewResult {
  /** Where the file was written, or null when there was no review to export (or when dry run). */
  path: string | null;
}

function latestReview(reviews: readonly ReviewSummary[]): ReviewSummary | null {
  let latest: ReviewSummary | null = null;
  for (const review of reviews) {
    if (latest === null || review.id > latest.id) latest = review;
  }
  return latest;
}

/**
 * Persist the latest review of a pull request as a Markdown file (issue #3).
 *
 * The body GitHub carries is exactly the Markdown the review agent produced — the same string
 * `buildReviewBody` shaped for the COMMENT review — so exporting means keeping that text locally,
 * where it can be kept, shared and diffed without opening the pull request on GitHub.
 */
export async function exportReviewMarkdown(deps: {
  github: GitHubClient;
  exportsRoot: string;
  logger: Logger;
  dryRun: boolean;
}, input: { repo: string; number: number }): Promise<ExportReviewResult> {
  const { github, exportsRoot, logger, dryRun } = deps;

  if (dryRun) {
    logger.info("dry run: review export not written", { repo: input.repo, number: input.number });
    return { path: null };
  }

  const reviews = await listReviews(github, input.repo, input.number);
  const latest = latestReview(reviews);
  if (!latest || typeof latest.body !== "string" || latest.body.length === 0) {
    logger.warn("no review to export for this pull request", { repo: input.repo, number: input.number });
    return { path: null };
  }

  const path = exportPathFor(exportsRoot, input.repo, input.number);
  await mkdir(exportsRoot, { recursive: true });
  await writeFile(path, `${latest.body}\n`, "utf8");
  return { path };
}
