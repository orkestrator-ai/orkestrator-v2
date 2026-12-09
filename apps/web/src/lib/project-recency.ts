/**
 * The "Most recent" project order of the sidebar's "By project" list: the
 * project interacted with most recently first. A project's recency is the
 * newest of
 *
 * - the last activity of any of its environments, its project home included
 *   (a prompt, or an agent starting, finishing or asking; the same time the
 *   "By activity" list's Newest first order reads), and
 * - the user's last prompt to its coordinator (`list_coordinator_activity`'s
 *   `lastUserPromptAt`), on the machine whose coordinator this window observes.
 *
 * Projects with neither come last. Ties, those undated projects included, keep
 * the manual order, so the list falls back to it rather than jumping around.
 * Folders stay together: a folder sorts by its newest member and its members
 * sort among themselves. Everything here is pure.
 */

import type { ProjectTreeEntry } from "@/lib/project-folders";
import type { RepositoryEntry } from "@/lib/federation/environment-list";

/** Milliseconds since the epoch, or -Infinity for a missing or unreadable time. */
export function recencyTime(at: string | null | undefined): number {
  if (!at) return Number.NEGATIVE_INFINITY;
  const time = Date.parse(at);
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

/** Sorts newest first; stable, so equal times keep their given (manual) order. */
export function sortByRecency<T>(items: readonly T[], timeOf: (item: T) => number): T[] {
  return items
    .map((item, index) => ({ item, index, time: timeOf(item) }))
    .sort((left, right) =>
      left.time === right.time
        ? left.index - right.index
        : left.time === Number.NEGATIVE_INFINITY
          ? 1
          : right.time === Number.NEGATIVE_INFINITY
            ? -1
            : right.time - left.time,
    )
    .map(({ item }) => item);
}

/**
 * Each project's recency on this window's machine, keyed by project id. A
 * project with no dated activity is absent.
 */
export function localProjectRecency(
  environments: readonly { projectId: string; lastActivityAt?: string | null }[],
  coordinatorPrompts: ReadonlyMap<string, string>,
): Map<string, number> {
  const recency = new Map<string, number>();
  const note = (projectId: string, time: number) => {
    if (time === Number.NEGATIVE_INFINITY) return;
    const previous = recency.get(projectId);
    if (previous === undefined || time > previous) recency.set(projectId, time);
  };
  for (const environment of environments) {
    note(environment.projectId, recencyTime(environment.lastActivityAt));
  }
  for (const [projectId, at] of coordinatorPrompts) note(projectId, recencyTime(at));
  return recency;
}

/**
 * The project tree in "Most recent" order: entries by their newest project,
 * and each folder's members by their own recency.
 */
export function sortProjectTreeByRecency<P extends { id: string }>(
  entries: readonly ProjectTreeEntry<P>[],
  recency: ReadonlyMap<string, number>,
): ProjectTreeEntry<P>[] {
  const timeOf = (project: P) => recency.get(project.id) ?? Number.NEGATIVE_INFINITY;
  const sorted = entries.map((entry): ProjectTreeEntry<P> =>
    entry.kind === "folder" ? { ...entry, projects: sortByRecency(entry.projects, timeOf) } : entry,
  );
  return sortByRecency(sorted, (entry) =>
    entry.kind === "project"
      ? timeOf(entry.project)
      : Math.max(Number.NEGATIVE_INFINITY, ...entry.projects.map(timeOf)),
  );
}

/**
 * The newest interaction with one repository heading's projects, across every
 * machine it is shown on. Only this window's machine reports its coordinators'
 * prompts (`coordinatorPrompts`); other machines contribute their
 * environments' activity.
 */
export function repositoryRecency(
  entry: Pick<RepositoryEntry, "members">,
  coordinatorPrompts: ReadonlyMap<string, string>,
): number {
  let newest = Number.NEGATIVE_INFINITY;
  for (const member of entry.members) {
    const projectId = member.project.ref.projectId;
    for (const environment of member.machine.environmentsByProject.get(projectId) ?? []) {
      newest = Math.max(newest, recencyTime(environment.lastActivityAt));
    }
    if (member.machine.bound) {
      newest = Math.max(newest, recencyTime(coordinatorPrompts.get(projectId)));
    }
  }
  return newest;
}
