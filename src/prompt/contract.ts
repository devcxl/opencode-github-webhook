/**
 * 每个 prompt 都以它结尾的回答契约：恰好一个围栏 JSON 块，以及首次回答不合契约时用的纠偏措辞——
 * 两者由同一份契约生成，四条链路才不会各说各话（曾经漂过：纠偏说 "nothing else"，prompt 说 "nothing after it"）。
 */

/** prompt 末尾那个围栏契约块。 */
export function contractFence(contract: string): string[] {
  return ["```json", contract, "```"];
}

/** 模型首次回答不合契约后唯一的一轮纠偏。 */
export function retryPromptFor(contract: string): (errors: string[]) => string {
  return (errors) =>
    [
      "Your previous answer did not contain a JSON block that matches the contract.",
      `Problems: ${errors.slice(0, 3).join("; ")}`,
      "Reply with exactly one fenced json block and nothing else.",
      ...contractFence(contract),
    ].join("\n");
}
