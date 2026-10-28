import { createHash } from "node:crypto";

/**
 * 一件工作的业务身份：dedupe key（design §9.2）。落库的行与唯一索引都依赖其精确格式，
 * 所以只有这一份实现；格式变了就是持久化契约变了。
 */

/** 标识"同一份 issue 内容"：编辑正文会产出新 job，重放同一条投递则不会。 */
export function issueBodyHash(title: string, body: string): string {
  return createHash("sha256").update(`${title}\n\n${body}`, "utf8").digest("hex").slice(0, 16);
}

/** 一次 review 的幂等键：同一 (repo, PR, head_sha) 只评审一次。 */
export function reviewKey(repo: string, number: number, headSha: string): string {
  return `review:${repo}#${number}@${headSha}`;
}

/** 一次 triage 的幂等键：正文 hash 变了才算新工作。 */
export function triageKey(repo: string, number: number, bodyHash: string): string {
  return `triage:${repo}#${number}@${bodyHash}`;
}

/** 一次 `ready` 作业的幂等键：正文 hash 变了，先前的授权就不再描述这段文本，才重新开工。 */
export function readyKey(repo: string, number: number, bodyHash: string): string {
  return `ready:${repo}#${number}@${bodyHash}`;
}
