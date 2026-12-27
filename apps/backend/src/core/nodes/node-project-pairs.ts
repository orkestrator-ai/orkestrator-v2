import { repositoryHint } from "@orkestrator/protocol/node-summaries";

/** One of this node's projects and its copy on another machine. */
export interface NodeProjectPair {
  projectId: string;
  leafProjectId: string;
  leafProjectName?: string;
  /** Further copies of the same repository there, which are left alone. */
  otherCopies: number;
}

/**
 * Pairs this node's projects with a node's copies, by repository identity.
 * One pair per repository: the first project with it here, and the first copy
 * of it there, so what syncs names one project on each side. Tickets and
 * project notes both pair this way.
 */
export function pairNodeProjects(
  local: ReadonlyArray<{ id: string; gitUrl?: string | null }>,
  remote: ReadonlyArray<{ projectId: string; name?: string; repositoryHint?: string }>,
): NodeProjectPair[] {
  const pairs: NodeProjectPair[] = [];
  const usedHints = new Set<string>();
  for (const project of local) {
    const hint = repositoryHint(project.gitUrl);
    if (!hint || usedHints.has(hint)) continue;
    usedHints.add(hint);
    const copies = remote.filter((entry) => entry.repositoryHint === hint);
    const copy = copies[0];
    if (!copy) continue;
    pairs.push({
      projectId: project.id,
      leafProjectId: copy.projectId,
      ...(copy.name ? { leafProjectName: copy.name } : {}),
      otherCopies: copies.length - 1,
    });
  }
  return pairs;
}
