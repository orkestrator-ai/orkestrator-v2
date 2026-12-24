import {
  isMultiReviewTerminalPhase,
  isMultiReviewWorkflow,
  joinMultiReviewTesting,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { applyMultiReviewLive } from "@orkestrator/protocol/multi-review-live";
import type { StoreApi } from "zustand/vanilla";
import type { PersistedWorkflowRecord } from "@/types";
import * as backend from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createWorkflowsApi } from "@/lib/backend/workflows";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { appCommandScope, defineScopedSlot } from "@/lib/node-scope-slots";
import { multiReviewStore, type MultiReviewState } from "@/stores/multiReviewStore";

/**
 * Every function here acts on one node's workflows: the `scope` it is given,
 * or the app's command scope when it is given none (callers with no scope yet:
 * the store resource sync and boot hydration). Workflow ids belong to one
 * node, so the unavailable markers and the reads in flight are held per scope
 * (plan item 3003).
 */

/** `scope`'s Multi Review reads: the suites' mocked named exports on the app's command scope. */
function workflowReadsApi(scope: NodeScope) {
  return backendApiForScope(scope, createWorkflowsApi, {
    getMultiReviewWorkflow: backend.getMultiReviewWorkflow,
    getMultiReviewWorkflowConditional: backend.getMultiReviewWorkflowConditional,
    listMultiReviewWorkflows: backend.listMultiReviewWorkflows,
  });
}

/**
 * Renderer-only marker on a stored workflow installed from a list row without
 * its detail (`omitDetail`). The review tab reads the workflow whole whenever
 * it is shown, and that point read never names the revision of such a record.
 */
interface DetailOmittedMarker {
  detailOmitted?: true;
  testing?: unknown;
}

/** Whether `workflow` is a list row stored without its detail. */
export function isMultiReviewWorkflowDetailOmitted(
  workflow: MultiReviewWorkflow | undefined,
): boolean {
  return (
    (workflow as (MultiReviewWorkflow & DetailOmittedMarker) | undefined)?.detailOmitted === true
  );
}

function snapshot(
  entry: PersistedWorkflowRecord<unknown> & DetailOmittedMarker,
): MultiReviewWorkflow | null {
  // A Test step is read beside the snapshot (`splitMultiReviewTesting`).
  const workflow = joinMultiReviewTesting(entry);
  if (
    !isMultiReviewWorkflow(workflow) ||
    workflow.id !== entry.id ||
    workflow.environmentId !== entry.environmentId
  )
    return null;
  return {
    ...workflow,
    backendRevision: entry.revision,
    ...(entry.detailOmitted === true ? { detailOmitted: true } : {}),
  } as MultiReviewWorkflow;
}

/** Upper bound on remembered unavailable workflow ids; the oldest is forgotten first. */
export const MAX_UNAVAILABLE_MULTI_REVIEW_MARKERS = 512;

/**
 * Workflows whose last point read found no usable record: the backend has
 * none, or what it holds fails validation in this client. Pane-layout restore
 * skips them, so a tab left pointing at a deleted review is not fetched again
 * on every layout change (each window, every time). A change event for the id
 * still reads it, and any read that finds a record clears the marker.
 */
interface MultiReviewPersistenceState {
  readonly unavailableWorkflows: Set<string>;
  /** Point reads in flight, by workflow. */
  readonly workflowReads: Map<string, WorkflowRead>;
  /**
   * Environments whose workflow list this scope has read (settled) or is
   * reading (pending), least recently read first. A failed read removes its
   * entry. Once a list has landed, change events and the resync pass keep the
   * store current, so pane-layout hydration need not read it again.
   */
  readonly environmentLists: Map<string, Promise<void>>;
  /**
   * The control fingerprint of the record each workflow's last read installed,
   * and that record's revision, least recently installed first
   * (network-bytes 2001).
   */
  readonly heldControls: Map<string, HeldControl>;
}

interface HeldControl {
  fingerprint: string;
  revision: number;
}

/** Upper bound on held control fingerprints; the oldest is forgotten first. */
export const MAX_HELD_MULTI_REVIEW_CONTROLS = 512;

/** Upper bound on remembered environment list reads; the oldest is forgotten first. */
export const MAX_REMEMBERED_MULTI_REVIEW_LISTS = 1024;

const persistenceState = defineScopedSlot<MultiReviewPersistenceState>(
  "multi-review-persistence",
  () => ({
    unavailableWorkflows: new Set(),
    workflowReads: new Map(),
    heldControls: new Map(),
    environmentLists: new Map(),
  }),
);

function markUnavailable(unavailableWorkflows: Set<string>, workflowId: string): void {
  unavailableWorkflows.delete(workflowId);
  unavailableWorkflows.add(workflowId);
  while (unavailableWorkflows.size > MAX_UNAVAILABLE_MULTI_REVIEW_MARKERS) {
    const oldest = unavailableWorkflows.values().next().value;
    if (oldest === undefined) break;
    unavailableWorkflows.delete(oldest);
  }
}

/** Whether the last point read of `workflowId` on `scope`'s node found no usable record. */
export function isMultiReviewWorkflowKnownUnavailable(
  workflowId: string,
  scope: NodeScope = appCommandScope(),
): boolean {
  return persistenceState(scope).unavailableWorkflows.has(workflowId);
}

/** Test seam: forget every unavailable marker and read in flight of `scope`. */
export function resetMultiReviewPersistenceForTests(scope: NodeScope = appCommandScope()): void {
  const state = persistenceState(scope);
  state.unavailableWorkflows.clear();
  state.workflowReads.clear();
  state.environmentLists.clear();
  state.heldControls.clear();
}

/**
 * Records one read of an environment's workflow list (boot hydration's batch
 * or a direct list read), so pane-layout hydration can reuse it.
 */
export function trackMultiReviewEnvironmentList(
  environmentId: string,
  read: Promise<unknown>,
  scope: NodeScope = appCommandScope(),
): void {
  const { environmentLists } = persistenceState(scope);
  const settled = read.then(() => undefined);
  environmentLists.delete(environmentId);
  environmentLists.set(environmentId, settled);
  while (environmentLists.size > MAX_REMEMBERED_MULTI_REVIEW_LISTS) {
    const oldest = environmentLists.keys().next().value;
    if (oldest === undefined) break;
    environmentLists.delete(oldest);
  }
  settled.catch(() => {
    if (environmentLists.get(environmentId) === settled) environmentLists.delete(environmentId);
  });
}

/**
 * Settles once `scope`'s store holds the environment's workflows: at once
 * when a list read already landed (boot hydration covers every environment),
 * after the read in flight when one is, and otherwise (or when that read
 * fails) after a list read of its own. Pane-layout hydration waits on this
 * rather than reading the list a second time (ui-performance plan item 2004).
 */
export function ensureMultiReviewWorkflowsForEnvironment(
  environmentId: string,
  scope: NodeScope = appCommandScope(),
): Promise<void> {
  const read = () =>
    hydrateMultiReviewWorkflowsForEnvironment(environmentId, scope).then(() => undefined);
  const listed = persistenceState(scope).environmentLists.get(environmentId);
  return listed ? listed.catch(read) : read();
}

type WorkflowRead = {
  /** Settles when the read in flight does. */
  settled: Promise<void>;
  /** The one follow-up read every caller that arrived meanwhile shares. */
  queued: Promise<MultiReviewWorkflow | null> | null;
};

function startWorkflowRead(
  scope: NodeScope,
  workflowId: string,
  read: WorkflowRead,
): Promise<MultiReviewWorkflow | null> {
  const { workflowReads } = persistenceState(scope);
  const result = hydrateMultiReviewWorkflowOnce(scope, workflowId);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  read.settled = settled;
  workflowReads.set(workflowId, read);
  void settled.then(() => {
    if (workflowReads.get(workflowId) === read && read.settled === settled && !read.queued) {
      workflowReads.delete(workflowId);
    }
  });
  return result;
}

/**
 * Installs the backend's record of one workflow into the store.
 *
 * At most one read per workflow is in flight. A call made while one runs
 * cannot know whether that read saw its change, so it waits for one follow-up
 * read shared by every caller that arrives in the meantime: a burst of change
 * events costs two reads, not one each. A held record is read conditionally,
 * so an unchanged workflow costs a revision check rather than the record.
 */
export function hydrateMultiReviewWorkflow(
  workflowId: string,
  scope: NodeScope = appCommandScope(),
): Promise<MultiReviewWorkflow | null> {
  const read = persistenceState(scope).workflowReads.get(workflowId);
  if (!read) {
    return startWorkflowRead(scope, workflowId, { settled: Promise.resolve(), queued: null });
  }
  if (read.queued) return read.queued;
  const queued = read.settled.then(() => {
    read.queued = null;
    return startWorkflowRead(scope, workflowId, read);
  });
  read.queued = queued;
  return queued;
}

async function hydrateMultiReviewWorkflowOnce(
  scope: NodeScope,
  workflowId: string,
): Promise<MultiReviewWorkflow | null> {
  // Held across the await: the scope may be disposed by the time it answers.
  const store = scope.store(multiReviewStore);
  const { unavailableWorkflows, heldControls } = persistenceState(scope);
  const api = workflowReadsApi(scope);
  const held = store.getState().workflows.get(workflowId);
  // The control fingerprint is named only while the store holds the record it
  // describes, so a live answer is laid over that record (network-bytes 2001).
  const heldControl = heldControls.get(workflowId);
  const sentControl =
    held !== undefined && heldControl?.revision === held.backendRevision
      ? heldControl.fingerprint
      : "";
  // A list row held without its detail is read whole, never as `unchanged`.
  const answer =
    held === undefined || isMultiReviewWorkflowDetailOmitted(held)
      ? await api.getMultiReviewWorkflow(workflowId)
      : await api.getMultiReviewWorkflowConditional(workflowId, held.backendRevision, sentControl);
  if (answer && "unchanged" in answer && answer.unchanged === true) {
    unavailableWorkflows.delete(workflowId);
    return store.getState().workflows.get(workflowId) ?? null;
  }
  if (answer && "controlOmitted" in answer) {
    const local = store.getState().workflows.get(workflowId);
    const laid =
      local &&
      sentControl !== "" &&
      answer.controlFingerprint === sentControl &&
      local.backendRevision === heldControl?.revision &&
      !isMultiReviewWorkflowDetailOmitted(local)
        ? applyMultiReviewLive(local, answer.live)
        : null;
    if (laid) {
      const workflow = { ...laid, backendRevision: answer.revision };
      unavailableWorkflows.delete(workflowId);
      store.getState().replaceWorkflow(workflow);
      holdControl(heldControls, workflowId, answer.controlFingerprint, answer.revision);
      return workflow;
    }
  }
  // A live answer that no longer fits the held record asks for the record.
  const entry =
    answer && "controlOmitted" in answer
      ? await api.getMultiReviewWorkflowConditional(workflowId, undefined, "")
      : answer;
  if (entry && ("unchanged" in entry || "controlOmitted" in entry)) {
    throw new Error("Invalid get_multi_review_workflow response");
  }
  if (!entry) {
    markUnavailable(unavailableWorkflows, workflowId);
    store.getState().removeWorkflow(workflowId);
    return null;
  }
  const workflow = snapshot(entry);
  if (!workflow) {
    markUnavailable(unavailableWorkflows, workflowId);
    return null;
  }
  unavailableWorkflows.delete(workflowId);
  store.getState().replaceWorkflow(workflow);
  const fingerprint = (entry as { controlFingerprint?: unknown }).controlFingerprint;
  if (typeof fingerprint === "string" && fingerprint !== "") {
    holdControl(heldControls, workflowId, fingerprint, workflow.backendRevision);
  } else {
    heldControls.delete(workflowId);
  }
  return workflow;
}

function holdControl(
  heldControls: Map<string, HeldControl>,
  workflowId: string,
  fingerprint: string,
  revision: number,
): void {
  heldControls.delete(workflowId);
  heldControls.set(workflowId, { fingerprint, revision });
  while (heldControls.size > MAX_HELD_MULTI_REVIEW_CONTROLS) {
    const oldest = heldControls.keys().next().value;
    if (oldest === undefined) break;
    heldControls.delete(oldest);
  }
}

/** Test seam: the control fingerprint `scope`'s reads hold for `workflowId`. */
export function heldMultiReviewControlFingerprintForTests(
  workflowId: string,
  scope: NodeScope = appCommandScope(),
): string | undefined {
  return persistenceState(scope).heldControls.get(workflowId)?.fingerprint;
}

export async function hydrateMultiReviewWorkflowsForEnvironment(
  environmentId: string,
  scope: NodeScope = appCommandScope(),
): Promise<MultiReviewWorkflow[]> {
  const store = scope.store(multiReviewStore);
  const { unavailableWorkflows } = persistenceState(scope);
  const read = workflowReadsApi(scope)
    .listMultiReviewWorkflows(environmentId, { omitDetail: true })
    .then((entries) =>
      installEnvironmentWorkflows(store, unavailableWorkflows, environmentId, entries),
    );
  trackMultiReviewEnvironmentList(environmentId, read, scope);
  return read;
}

/**
 * Install one environment's listed workflows, however they were read: the
 * list is authoritative, so workflows of that environment it omits are removed.
 */
export function applyMultiReviewWorkflowsForEnvironment(
  environmentId: string,
  entries: ReadonlyArray<PersistedWorkflowRecord<unknown>>,
  scope: NodeScope = appCommandScope(),
): MultiReviewWorkflow[] {
  return installEnvironmentWorkflows(
    scope.store(multiReviewStore),
    persistenceState(scope).unavailableWorkflows,
    environmentId,
    entries,
  );
}

function installEnvironmentWorkflows(
  store: StoreApi<MultiReviewState>,
  unavailableWorkflows: Set<string>,
  environmentId: string,
  entries: ReadonlyArray<PersistedWorkflowRecord<unknown>>,
): MultiReviewWorkflow[] {
  const workflows = entries.flatMap((entry) => {
    const workflow = snapshot(entry);
    return workflow ? [workflow] : [];
  });
  const ids = new Set(workflows.map((workflow) => workflow.id));
  for (const [id, workflow] of store.getState().workflows) {
    if (workflow.environmentId === environmentId && !ids.has(id)) {
      store.getState().removeWorkflow(id);
    }
  }
  const installed: MultiReviewWorkflow[] = [];
  for (const workflow of workflows) {
    unavailableWorkflows.delete(workflow.id);
    const held = store.getState().workflows.get(workflow.id);
    // A whole record at the same or a newer revision is kept over a list row
    // without its detail.
    if (
      held &&
      isMultiReviewWorkflowDetailOmitted(workflow) &&
      !isMultiReviewWorkflowDetailOmitted(held) &&
      held.backendRevision >= workflow.backendRevision
    ) {
      installed.push(held);
      continue;
    }
    store.getState().replaceWorkflow(workflow);
    installed.push(workflow);
  }
  return installed;
}

/**
 * The single non-terminal workflow an environment is allowed to hold, if any.
 *
 * Read from the backend rather than the store because the store is a projection
 * that a closed tab, a reload, or an event missed while the environment was
 * inactive can leave behind — and this answer decides whether a launch may
 * proceed. The backend enforces the same rule on write, so a second client
 * racing this check is still refused there.
 */
export async function findActiveMultiReviewWorkflow(
  environmentId: string,
  scope: NodeScope = appCommandScope(),
): Promise<MultiReviewWorkflow | null> {
  const workflows = await hydrateMultiReviewWorkflowsForEnvironment(environmentId, scope);
  return workflows.find((workflow) => !isMultiReviewTerminalPhase(workflow.phase)) ?? null;
}
