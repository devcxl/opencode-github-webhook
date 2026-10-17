/**
 * The answer contract every prompt ends with: exactly one fenced JSON block, and the retry wording
 * for a first answer that missed it — generated from the same contract so the four flows cannot
 * drift apart (they did: the retry said "nothing else", the prompt "nothing after it").
 */

/** The fenced contract block as it appears at the end of a prompt. */
export function contractFence(contract: string): string[] {
  return ["```json", contract, "```"];
}

/** The single corrective round after the model's first answer missed the contract. */
export function retryPromptFor(contract: string): (errors: string[]) => string {
  return (errors) =>
    [
      "Your previous answer did not contain a JSON block that matches the contract.",
      `Problems: ${errors.slice(0, 3).join("; ")}`,
      "Reply with exactly one fenced json block and nothing else.",
      ...contractFence(contract),
    ].join("\n");
}
