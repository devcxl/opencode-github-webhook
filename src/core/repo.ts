/**
 * Repository identity — the `owner/name` string every layer speaks in.
 *
 * Deliberately neutral: the GitHub API layer, the workspace layer and the host all parse the same
 * repository names, so this helper must not live inside any of them.
 */
export function parseRepo(fullName: string): { owner: string; name: string } {
  const [owner, name] = fullName.split("/");
  if (!owner || !name) throw new Error(`invalid repository name: ${fullName}`);
  return { owner, name };
}
