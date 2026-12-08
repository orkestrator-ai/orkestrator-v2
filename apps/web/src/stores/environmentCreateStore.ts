import type { BackendId } from "@orkestrator/protocol/federation";
import { create } from "zustand";
import type { EnvironmentType } from "@/types";

/**
 * What the window shows of environment creates it started (ui-performance
 * 2006, FB-6). A window store: these are views of this window's own requests,
 * keyed by the node each was sent to.
 *
 * The backend owns the environment record. A placeholder row is only a view of
 * a create request in flight: it is never in an environment store, never
 * selectable, and its temporary id is never sent anywhere. It is removed when
 * the request settles, in the same update that adds the real row on success.
 */

/** Prefix of a placeholder's temporary id; no backend id has it. */
export const PENDING_ENVIRONMENT_ID_PREFIX = "pending-create:";

export function isPendingEnvironmentId(id: string): boolean {
  return id.startsWith(PENDING_ENVIRONMENT_ID_PREFIX);
}

export interface PendingEnvironmentCreate {
  /** Temporary id, `pending-create:…`; never sent to a backend. */
  id: string;
  nodeId: BackendId;
  projectId: string;
  /** The name the user typed, or empty when the backend picks one. */
  name: string;
  environmentType: EnvironmentType;
  /** Startup waits while this create still has a launch configuration write. */
  configuringEnvironmentId?: string;
}

/**
 * A create that failed before its environment existed: the dialog reopens on
 * `nodeId`/`projectId` with `draft` filled back in and `error` shown.
 */
export interface FailedEnvironmentCreate<Draft = unknown> {
  nodeId: BackendId;
  projectId: string;
  draft: Draft;
  error: string;
}

/** A warning shown on a created environment's row, e.g. no GitHub access. */
export interface EnvironmentCreateNotice {
  title: string;
  description: string;
}

/** Bounds (AGENTS.md invariant 11): each entry settles or is dismissed. */
export const MAX_PENDING_ENVIRONMENT_CREATES = 32;
export const MAX_ENVIRONMENT_CREATE_NOTICES = 64;

interface EnvironmentCreateState {
  pending: readonly PendingEnvironmentCreate[];
  failed: readonly FailedEnvironmentCreate[];
  /** By environment id (ids are UUIDs, unique across machines). */
  notices: ReadonlyMap<string, EnvironmentCreateNotice>;
  /** How many create dialogs are open, so a failure does not stack a second one. */
  openDialogs: number;
}

export const useEnvironmentCreateStore = create<EnvironmentCreateState>(() => ({
  pending: [],
  failed: [],
  notices: new Map(),
  openDialogs: 0,
}));

let nextPendingId = 0;

/** Shows a "Creating…" row; returns the placeholder's temporary id. */
export function addPendingEnvironmentCreate(entry: Omit<PendingEnvironmentCreate, "id">): string {
  const id = `${PENDING_ENVIRONMENT_ID_PREFIX}${++nextPendingId}`;
  useEnvironmentCreateStore.setState((state) => ({
    pending: [...state.pending.slice(-(MAX_PENDING_ENVIRONMENT_CREATES - 1)), { ...entry, id }],
  }));
  return id;
}

export function noteEnvironmentCreateConfiguring(id: string, environmentId: string): void {
  useEnvironmentCreateStore.setState((state) => ({
    pending: state.pending.map((entry) =>
      entry.id === id ? { ...entry, configuringEnvironmentId: environmentId } : entry,
    ),
  }));
}

export function isEnvironmentCreateConfiguring(environmentId: string): boolean {
  return useEnvironmentCreateStore
    .getState()
    .pending.some((entry) => entry.configuringEnvironmentId === environmentId);
}

export function removePendingEnvironmentCreate(id: string): void {
  useEnvironmentCreateStore.setState((state) =>
    state.pending.some((entry) => entry.id === id)
      ? { pending: state.pending.filter((entry) => entry.id !== id) }
      : {},
  );
}

/** Keeps one failure per node and project: the latest is the one to retry. */
export function recordFailedEnvironmentCreate<Draft>(
  failure: FailedEnvironmentCreate<Draft>,
): void {
  useEnvironmentCreateStore.setState((state) => ({
    failed: [
      ...state.failed.filter(
        (entry) => entry.nodeId !== failure.nodeId || entry.projectId !== failure.projectId,
      ),
      failure,
    ].slice(-MAX_PENDING_ENVIRONMENT_CREATES),
  }));
}

/** Removes and returns the failure the dialog for `nodeId`/`projectId` should restore. */
export function takeFailedEnvironmentCreate<Draft>(
  nodeId: BackendId,
  projectId: string,
): FailedEnvironmentCreate<Draft> | null {
  const failure = useEnvironmentCreateStore
    .getState()
    .failed.find((entry) => entry.nodeId === nodeId && entry.projectId === projectId);
  if (!failure) return null;
  useEnvironmentCreateStore.setState((state) => ({
    failed: state.failed.filter((entry) => entry !== failure),
  }));
  return failure as FailedEnvironmentCreate<Draft>;
}

export function setEnvironmentCreateNotice(
  environmentId: string,
  notice: EnvironmentCreateNotice,
): void {
  useEnvironmentCreateStore.setState((state) => {
    const notices = new Map(state.notices);
    notices.delete(environmentId);
    notices.set(environmentId, notice);
    while (notices.size > MAX_ENVIRONMENT_CREATE_NOTICES) {
      notices.delete(notices.keys().next().value!);
    }
    return { notices };
  });
}

export function dismissEnvironmentCreateNotice(environmentId: string): void {
  useEnvironmentCreateStore.setState((state) => {
    if (!state.notices.has(environmentId)) return {};
    const notices = new Map(state.notices);
    notices.delete(environmentId);
    return { notices };
  });
}

/** A create dialog opened; returns the matching close. */
export function noteEnvironmentCreateDialogOpen(): () => void {
  useEnvironmentCreateStore.setState((state) => ({ openDialogs: state.openDialogs + 1 }));
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    useEnvironmentCreateStore.setState((state) => ({
      openDialogs: Math.max(0, state.openDialogs - 1),
    }));
  };
}

/** Test-only: back to the empty state. */
export function resetEnvironmentCreateStoreForTests(): void {
  useEnvironmentCreateStore.setState({
    pending: [],
    failed: [],
    notices: new Map(),
    openDialogs: 0,
  });
}
