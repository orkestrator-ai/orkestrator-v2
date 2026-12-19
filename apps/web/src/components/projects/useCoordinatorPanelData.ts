import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CoordinatorSnapshot, ProjectGitStatus } from "@orkestrator/protocol/coordinator";
import {
  classifyViewSnapshotResponse,
  type ViewRevisionStamp,
} from "@orkestrator/protocol/view-sync";
import { useCoordinatedRead } from "@/hooks/useCoordinatedRead";
import { onResourceChanged, onViewSafetyCheck } from "@/lib/resource-sync";
import { readFailuresFreshnessNotice, type FreshnessNotice } from "@/lib/view-freshness";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { coordinatorSnapshotStore } from "@/stores/coordinatorSnapshotStore";

/**
 * Low-frequency probe for Git changes made outside Orkestrator (a terminal
 * checkout, a push from another machine). Only while the panel is open and the
 * document visible; the read coordinator pauses it otherwise.
 */
export const GIT_STATUS_PROBE_INTERVAL_MS = 60_000;
/**
 * Safety-net cadence for the coordinator view while the panel is open. Change
 * announcements drive every prompt read; this only bounds a missed one.
 */
export const COORDINATOR_VIEW_POLL_INTERVAL_MS = 60_000;
/**
 * Focus and visibility both fire when a window is brought back; one probe per
 * this window serves both, and a read that already ran recently serves them.
 */
export const COORDINATOR_FOCUS_PROBE_MIN_INTERVAL_MS = 10_000;

export function isCoordinatorSnapshot(value: unknown): value is CoordinatorSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  const workspace = candidate.workspace as Record<string, unknown> | null | undefined;
  return (
    typeof workspace === "object" &&
    workspace !== null &&
    typeof workspace.projectId === "string" &&
    Array.isArray(workspace.conversations) &&
    typeof candidate.providerAvailability === "object" &&
    candidate.providerAvailability !== null &&
    Array.isArray(candidate.workflows)
  );
}

interface CoordinatorViewValue {
  projectId: string;
  /** `undefined`: unchanged (keep the body held); `null`: the workspace is gone. */
  snapshot: CoordinatorSnapshot | null | undefined;
  stamp: ViewRevisionStamp | null;
  /** Direct-answer sequence when the read started (see `directSeq`). */
  directSeq: number;
}

/**
 * Coordinator panel data: the coordinator snapshot and the project's Git status.
 *
 * **Ownership.** Panel-owned, not an always-mounted store: this panel is the
 * only consumer, it rehydrates on every mount, and the read coordinator
 * re-reads it after a transport reconnect or server switch. The backend stays
 * authoritative; every mutation remains a direct command whose answer is
 * applied through {@link CoordinatorPanelData.applySnapshot}.
 *
 * **Remembered view.** What the panel last showed for a project is kept in
 * the node's `coordinatorSnapshotStore` (bounded to a few projects). A mount
 * or project change draws it at once, with `loading` still set, and the
 * ensure call and conditional read replace it; only a project with nothing
 * kept shows the spinner. The kept copy is never sent back as a stamp, so the
 * first read after a mount always returns a body.
 *
 * **Coordinator view.** Subscribes to scoped `coordinator` resource changes
 * (and `config`, which decides provider availability) before hydrating; an
 * event that arrives while the workspace is still being ensured is replayed as
 * one read once the view is live. Reads are conditional
 * (`get_project_coordinator_view`): an unchanged snapshot costs a bodiless
 * answer and no render. Missed events are recovered by the resource-sync
 * safety cadence (five-minute interval and resource revision gaps), transport
 * reconnects and focus, with a 60-second conditional read as the backstop.
 *
 * **Repository status.** Separate: an external Git command does not emit a
 * coordinator event. A 60-second visible-only probe, a guarded focus probe,
 * and explicit fetch/sync/switch keep it current; a newer status persisted by
 * any client or backend path also arrives inside the coordinator snapshot and
 * is adopted from there. Status reads never fetch; fetch-on-open stays subject
 * to the backend's shared fetch cooldown.
 *
 * **Fencing.** Every answer carries its project identity and is dropped if the
 * panel has moved to another project; a view body read before a direct answer
 * was applied is discarded and re-read rather than overwriting newer state.
 */
export interface CoordinatorPanelData {
  snapshot: CoordinatorSnapshot | null;
  snapshotConfirmed: boolean;
  git: ProjectGitStatus | null;
  loading: boolean;
  error: string | null;
  /** Dismisses `error`. A later failed load sets it again. */
  clearError: () => void;
  /** Set only while background reads are failing; the panel keeps its last state. */
  freshness: FreshnessNotice | null;
  /** Ensures the workspace, then reads status and requests a policy-bound fetch. */
  load: () => Promise<void>;
  /** Applies a direct (mutation) answer for the current project. */
  applySnapshot: (snapshot: CoordinatorSnapshot | null | undefined) => void;
  applyGit: (status: ProjectGitStatus | null | undefined) => void;
  /** Coalesced hint that the coordinator snapshot may have changed. */
  invalidateView: () => void;
  /** Explicit refresh: resolves after a coordinator read started after the call. */
  refreshView: () => Promise<void>;
}

export function useCoordinatorPanelData(projectId: string): CoordinatorPanelData {
  const nodeBackend = useScopeBackend();
  // The same node `useScopeBackend` reads from.
  const remembered = useScopesWithCommandFallback().scope.store(coordinatorSnapshotStore);
  const instance = useId();
  const projectRef = useRef(projectId);
  // Drawn until this mount's own reads answer; never used as a read stamp.
  const [snapshot, setSnapshot] = useState<CoordinatorSnapshot | null>(
    () => remembered.getState().remembered.get(projectId)?.snapshot ?? null,
  );
  const [git, setGit] = useState<ProjectGitStatus | null>(
    () => remembered.getState().remembered.get(projectId)?.git ?? null,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [readyProject, setReadyProject] = useState<string | null>(null);
  const [viewFailures, setViewFailures] = useState(0);
  const [gitFailures, setGitFailures] = useState(0);
  // A new project starts from what was kept for it; nothing from the
  // previous one applies.
  const [shownProject, setShownProject] = useState(projectId);
  if (shownProject !== projectId) {
    const kept = remembered.getState().remembered.get(projectId);
    setShownProject(projectId);
    setSnapshot(kept?.snapshot ?? null);
    setGit(kept?.git ?? null);
    setReadyProject(null);
    setLoading(true);
    setError(null);
    setViewFailures(0);
    setGitFailures(0);
  }
  const ready = readyProject === projectId;
  const stampRef = useRef<ViewRevisionStamp | null>(null);
  const directSeqRef = useRef(0);
  const gitRef = useRef<ProjectGitStatus | null>(null);
  const liveRef = useRef(false);
  const pendingViewReadRef = useRef(false);
  const lastProbeRef = useRef(0);
  const visitRef = useRef<{ confirmed: boolean } | null>(null);
  useLayoutEffect(() => {
    projectRef.current = projectId;
    visitRef.current = { confirmed: false };
    liveRef.current = false;
    pendingViewReadRef.current = false;
    stampRef.current = null;
    gitRef.current = null;
    directSeqRef.current += 1;
    return () => {
      visitRef.current = null;
    };
  }, [projectId, nodeBackend, remembered]);

  const applyGit = useCallback(
    (next: ProjectGitStatus | null | undefined) => {
      if (!visitRef.current || !next || next.projectId !== projectRef.current) return;
      const current = gitRef.current;
      // Status revisions only grow per project; an older answer arriving late
      // (a slow fetch racing a newer status read) must not roll the view back.
      if (current && current.projectId === next.projectId && next.revision < current.revision) {
        return;
      }
      gitRef.current = next;
      setGit(next);
      remembered.getState().rememberGit(next);
    },
    [remembered],
  );

  const adoptSnapshot = useCallback(
    (next: CoordinatorSnapshot) => {
      setSnapshot(next);
      remembered.getState().rememberSnapshot(next);
      // The persisted status inside the snapshot is adopted only when strictly
      // newer: the backend keeps the revision when the material is unchanged,
      // so an equal revision carries nothing this panel has not already read.
      const persisted = next.workspace.repositoryStatus;
      const current = gitRef.current;
      if (persisted && (!current || persisted.revision > current.revision)) applyGit(persisted);
    },
    [applyGit, remembered],
  );

  const applySnapshot = useCallback(
    (next: CoordinatorSnapshot | null | undefined) => {
      if (!visitRef.current || !next || next.workspace.projectId !== projectRef.current) return;
      // A direct answer is not stamped: forget the held stamp so the next view
      // read sends a body, and discard view reads that started before it.
      directSeqRef.current += 1;
      stampRef.current = null;
      adoptSnapshot(next);
    },
    [adoptSnapshot],
  );

  const view = useCoordinatedRead<CoordinatorViewValue>({
    key: { resource: "coordinator-view", target: projectId, view: instance },
    enabled: ready,
    readOnSubscribe: false,
    demand: {
      active: ready,
      intervalMs: COORDINATOR_VIEW_POLL_INTERVAL_MS,
      priority: "standard",
    },
    read: async () => {
      const pid = projectId;
      const sent = stampRef.current;
      const directSeq = directSeqRef.current;
      const answer = await nodeBackend.getProjectCoordinatorView(pid, sent);
      const classified = classifyViewSnapshotResponse(answer, isCoordinatorSnapshot);
      if (classified.kind === "invalid") {
        throw new Error("The backend returned an invalid coordinator view");
      }
      if (classified.kind !== "outcome") {
        return { projectId: pid, snapshot: classified.snapshot, stamp: null, directSeq };
      }
      const outcome = classified.outcome;
      const stamp = { generation: outcome.generation, revision: outcome.revision };
      if (outcome.status === "unchanged") {
        // Only meaningful for the exact stamp that was sent.
        if (!sent || sent.generation !== stamp.generation || sent.revision !== stamp.revision) {
          throw new Error("The backend confirmed a coordinator view this client did not send");
        }
        return { projectId: pid, snapshot: undefined, stamp, directSeq };
      }
      if (outcome.status === "deleted") {
        return { projectId: pid, snapshot: null, stamp, directSeq };
      }
      return { projectId: pid, snapshot: outcome.snapshot, stamp, directSeq };
    },
    onState: (state) => {
      if (!visitRef.current) return;
      if (state.status === "error") setViewFailures(state.failures);
      if (state.status !== "current" || !state.value) return;
      setViewFailures(0);
      const value = state.value;
      if (value.projectId !== projectRef.current) return;
      if (value.directSeq !== directSeqRef.current) {
        // A direct answer landed while this read was out; it may be newer.
        stampRef.current = null;
        view.invalidate();
        return;
      }
      stampRef.current = value.stamp;
      if (value.snapshot === undefined) return;
      if (value.snapshot === null) {
        setSnapshot(null);
        remembered.getState().forget(value.projectId);
        return;
      }
      if (value.snapshot.workspace.projectId !== projectRef.current) return;
      adoptSnapshot(value.snapshot);
    },
  });

  const gitEnabled = ready && projectId !== ORKESTRATOR_WORKSPACE_ID;
  const gitRead = useCoordinatedRead<ProjectGitStatus>({
    key: { resource: "project-git-status", target: projectId },
    enabled: gitEnabled,
    readOnSubscribe: false,
    demand: { active: gitEnabled, intervalMs: GIT_STATUS_PROBE_INTERVAL_MS, priority: "auxiliary" },
    read: () => {
      lastProbeRef.current = Date.now();
      return nodeBackend.getProjectGitStatus(projectId);
    },
    onState: (state) => {
      if (state.status === "error") setGitFailures(state.failures);
      if (state.status === "current") {
        setGitFailures(0);
        applyGit(state.value);
      }
    },
  });

  const invalidateView = view.invalidate;
  const requestViewRead = useCallback(() => {
    if (!liveRef.current) {
      pendingViewReadRef.current = true;
      return;
    }
    invalidateView();
  }, [invalidateView]);

  // Subscribe before hydrating. Declared ahead of the load effect so a change
  // announced while the workspace is being ensured is never lost.
  useEffect(() => {
    const offCoordinator = onResourceChanged("coordinator", (change) => {
      if (change.id === projectRef.current || change.projectId === projectRef.current) {
        requestViewRead();
      }
    });
    // Provider availability is derived from configuration.
    const offConfig = onResourceChanged("config", () => requestViewRead());
    const offSafety = onViewSafetyCheck(() => requestViewRead());
    return () => {
      offCoordinator();
      offConfig();
      offSafety();
    };
  }, [requestViewRead]);

  const hydrate = useCallback(() => {
    const pid = projectId;
    const visit = visitRef.current;
    if (!visit || projectRef.current !== pid) return Promise.resolve();
    return nodeBackend
      .ensureProjectCoordinator(pid)
      .then(async (coordinator) => {
        if (visitRef.current !== visit) return;
        visit.confirmed = true;
        applySnapshot(coordinator);
        setReadyProject(pid);
        if (pid === ORKESTRATOR_WORKSPACE_ID) return;
        lastProbeRef.current = Date.now();
        const status = await nodeBackend.getProjectGitStatus(pid);
        if (visitRef.current !== visit) return;
        applyGit(status);
        // Fetch-on-open: the backend's fetch cooldown decides whether this
        // reaches the remote; an in-flight fetch from another client is joined.
        void nodeBackend
          .fetchProjectGit(pid)
          .then((status) => {
            if (visitRef.current === visit) applyGit(status);
          })
          .catch(() => undefined);
      })
      .catch((cause: unknown) => {
        if (visitRef.current !== visit) return;
        // The backend could not open it: a remembered view this visit never
        // confirmed must not stand in for a workspace that is unavailable now.
        if (!visit.confirmed) {
          setSnapshot(null);
          setGit(null);
          remembered.getState().forget(pid);
        }
        setError(cause instanceof Error ? cause.message : "Coordinator could not be opened");
      })
      .finally(() => {
        if (visitRef.current === visit) setLoading(false);
      });
  }, [applyGit, applySnapshot, projectId, nodeBackend, remembered]);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    return hydrate();
  }, [hydrate]);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // Runs after `useCoordinatedRead` subscribed for the ready project, so an
  // invalidation queued during hydration reaches a live subscription.
  useEffect(() => {
    liveRef.current = ready;
    if (!ready || !pendingViewReadRef.current) return;
    pendingViewReadRef.current = false;
    invalidateView();
  }, [invalidateView, ready]);

  const invalidateGit = gitRead.invalidate;
  useEffect(() => {
    if (!ready) return;
    const probe = () => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - lastProbeRef.current < COORDINATOR_FOCUS_PROBE_MIN_INTERVAL_MS) return;
      lastProbeRef.current = now;
      if (gitEnabled) invalidateGit();
      invalidateView();
    };
    window.addEventListener("focus", probe);
    document.addEventListener("visibilitychange", probe);
    return () => {
      window.removeEventListener("focus", probe);
      document.removeEventListener("visibilitychange", probe);
    };
  }, [gitEnabled, invalidateGit, invalidateView, ready]);

  const clearError = useCallback(() => setError(null), []);
  const freshness = readFailuresFreshnessNotice(
    Math.max(viewFailures, gitFailures),
    viewFailures > 1 && gitFailures > 1
      ? "the Coordinator and repository status"
      : viewFailures > 1
        ? "the Coordinator"
        : "the repository status",
  );

  const viewRefresh = view.refresh;
  const refreshView = useCallback(async () => {
    await viewRefresh();
  }, [viewRefresh]);

  return {
    snapshot: snapshot && snapshot.workspace.projectId === projectId ? snapshot : null,
    snapshotConfirmed: ready,
    git: git && git.projectId === projectId ? git : null,
    loading,
    error,
    clearError,
    freshness,
    load,
    applySnapshot,
    applyGit,
    invalidateView: requestViewRead,
    refreshView,
  };
}
