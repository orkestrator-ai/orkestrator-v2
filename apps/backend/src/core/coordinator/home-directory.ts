import { repositoryHint } from "@orkestrator/protocol/node-summaries";
export { homeDirectory, homeFleet } from "@orkestrator/protocol/portal-layout";

/**
 * Whether the project an owning backend holds now is still the one a
 * directory key named. The command node resolves keys from cached summaries,
 * so a project whose repository changed in place under the same id must not
 * receive work meant for the old repository: a repository key must match the
 * project's current repository, and a project key (no repository) must name
 * this project and the project must still have no repository.
 */
export function projectMatchesDirectoryKey(
  project: { id: string; gitUrl?: unknown },
  key: string,
): boolean {
  const hint = repositoryHint(project.gitUrl);
  if (hint) return hint === key;
  try {
    const parsed: unknown = JSON.parse(key);
    return (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[1] === "project" &&
      parsed[2] === project.id
    );
  } catch {
    return false;
  }
}
