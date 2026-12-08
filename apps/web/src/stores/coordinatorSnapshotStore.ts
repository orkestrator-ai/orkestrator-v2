import type { CoordinatorSnapshot, ProjectGitStatus } from "@orkestrator/protocol/coordinator";
import { defineScopedStore, scopedStoreHook } from "@/lib/node-scope/scoped-store";

/**
 * How many projects' Coordinators one node remembers (invariant 11). A user
 * moves between a few projects at a time; the least recently shown goes first.
 */
export const MAX_REMEMBERED_COORDINATORS = 8;

/** What a project's Coordinator panel showed last, to draw at once on return. */
export interface RememberedCoordinator {
  snapshot: CoordinatorSnapshot;
  git: ProjectGitStatus | null;
}

export interface CoordinatorSnapshotState {
  /** By project id, least recently written first. */
  remembered: Map<string, RememberedCoordinator>;
  /** Keeps `snapshot` for its own project; a snapshot for no workspace is ignored. */
  rememberSnapshot: (snapshot: CoordinatorSnapshot) => void;
  /** Keeps `git` beside the project's snapshot; nothing is kept without one. */
  rememberGit: (git: ProjectGitStatus) => void;
  /** The workspace is gone: nothing of it is shown again. */
  forget: (projectId: string) => void;
}

function withEntry(
  remembered: Map<string, RememberedCoordinator>,
  projectId: string,
  entry: RememberedCoordinator,
): Map<string, RememberedCoordinator> {
  const next = new Map(remembered);
  // Re-inserting moves the project to the most recent end.
  next.delete(projectId);
  next.set(projectId, entry);
  while (next.size > MAX_REMEMBERED_COORDINATORS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

/**
 * The last Coordinator snapshot and repository status per project, for this
 * node (plan item 2003, NV-2). The panel unmounts whenever another board tab
 * or an environment is shown; on return it draws what is kept here while its
 * ensure call and conditional read run, and replaces it with their answer.
 * Nothing here is authoritative and nothing reads it but that panel.
 */
export const coordinatorSnapshotStore = defineScopedStore<CoordinatorSnapshotState>(
  "coordinator-snapshot",
  () => (set) => ({
    remembered: new Map(),
    rememberSnapshot: (snapshot) =>
      set((state) => {
        const projectId = snapshot.workspace.projectId;
        const current = state.remembered.get(projectId);
        if (current?.snapshot === snapshot) return {};
        return {
          remembered: withEntry(state.remembered, projectId, {
            snapshot,
            git: current?.git ?? null,
          }),
        };
      }),
    rememberGit: (git) =>
      set((state) => {
        const current = state.remembered.get(git.projectId);
        if (!current || current.git === git) return {};
        return {
          remembered: withEntry(state.remembered, git.projectId, { ...current, git }),
        };
      }),
    forget: (projectId) =>
      set((state) => {
        if (!state.remembered.has(projectId)) return {};
        const remembered = new Map(state.remembered);
        remembered.delete(projectId);
        return { remembered };
      }),
  }),
);

/**
 * Reads the nearest node scope's remembered Coordinators; other code uses
 * `scope.store(coordinatorSnapshotStore)`.
 */
export const useCoordinatorSnapshotStore = scopedStoreHook(coordinatorSnapshotStore);
