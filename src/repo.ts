/**
 * 仓库身份——所有层通用的 `owner/name` 字符串。
 *
 * 刻意保持中立：GitHub API 层、workspace 层与 host 都要解析同一种仓库名，所以这个助手不能住在它们任何一层里。
 */

/** 拆出 owner 与 name；格式不对直接抛错，不做猜测。 */
export function parseRepo(fullName: string): { owner: string; name: string } {
  const [owner, name] = fullName.split("/");
  if (!owner || !name) throw new Error(`invalid repository name: ${fullName}`);
  return { owner, name };
}
