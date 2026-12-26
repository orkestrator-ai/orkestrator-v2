import {
  extractBuildPipelineDetail,
  mergeBuildPipelineDetail,
  type BuildPipelineDetail,
} from "@orkestrator/protocol/build-pipeline-detail";
import { applyBuildPipelineLive } from "@orkestrator/protocol/build-pipeline-live";
import { backfillLegacyTestResults } from "@orkestrator/protocol/structured-review";
import type { StoreApi } from "zustand/vanilla";
import * as backend from "@/lib/backend";
import { isBuildPipelineLiveAnswer } from "@/lib/backend/build-pipelines";
import { backendApiForScope } from "@/lib/backend/client";
import { createWorkflowsApi } from "@/lib/backend/workflows";
import { hydrationActivity } from "@/lib/hydration-activity";
import { UNKNOWN_LIST_REVISION } from "@/lib/backend/projects-environments";
import { listCacheOpening } from "@/lib/list-cache-opening";
import {
  listCacheClearEpoch,
  listPartRevisionFor,
  pipelineListTokens,
  recordListPart,
} from "@/lib/list-revisions";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { appCommandScope, defineScopedSlot } from "@/lib/node-scope-slots";
import {
  BUILD_PIPELINE_VERSION,
  buildPipelineFinishedAt,
  buildPipelineStore,
  isBuildPipeline,
  withBuildPipelineFinishedAt,
  type BuildPipeline,
  type BuildPipelineState,
} from "@/stores/buildPipelineStore";
import type { PersistedBuildPipeline } from "@/types";

export { isBuildPipeline } from "@/stores/buildPipelineStore";

type PipelineLoader = (pipelineId: string) => Promise<PersistedBuildPipeline<BuildPipeline> | null>;
type PipelineListLoader = (
  projectId: string,
) => Promise<Array<PersistedBuildPipeline<BuildPipeline>>>;

/**
 * Every function here acts on one node's pipelines: the `scope` it is given,
 * or the app's command scope when it is given none (callers with no scope
 * yet). Pipeline ids belong to one node, so the hydration markers, the
 * unavailable markers, the watched transcripts and the reads in flight are
 * held per scope (plan item 3011).
 */

/** `scope`'s pipeline reads: the suites' mocked named exports on the app's command scope. */
function pipelineReadsApi(scope: NodeScope) {
  return backendApiForScope(scope, createWorkflowsApi, {
    getBuildPipeline: backend.getBuildPipeline,
    getBuildPipelineConditional: backend.getBuildPipelineConditional,
    getBuildPipelineControl: backend.getBuildPipelineControl,
    getBuildPipelineLive: backend.getBuildPipelineLive,
    listBuildPipelinesConditional: backend.listBuildPipelinesConditional,
  });
}

const MAX_PIPELINE_HYDRATION_MARKERS = 2_048;
const MAX_PROJECT_HYDRATION_MARKERS = 512;
/**
 * Held details, by pipeline. A miss costs one full record, never a wrong
 * one. The values are the store's own objects most of the time, so an entry
 * mostly costs a reference.
 */
const MAX_HELD_DETAILS = 256;

/** The detail of the last full record a point read received, and its fingerprint. */
interface HeldDetail {
  fingerprint: string;
  detail: BuildPipelineDetail;
}

type PipelineRead = {
  /** Settles when the read in flight does. */
  settled: Promise<void>;
  /** The one follow-up read every caller that arrived meanwhile shares. */
  queued: { options: HydrateBuildPipelineOptions; result: Promise<BuildPipeline | null> } | null;
};

interface BuildPipelinePersistenceState {
  /** The last hydration generation handed out on this node. */
  hydrationGeneration: number;
  readonly pipelineHydrationGenerations: Map<string, number>;
  readonly projectHydrationGenerations: Map<string, number>;
  readonly pipelineDeletionGenerations: Map<string, number>;
  /**
   * Pipelines whose last point read found no usable record: deleted, or
   * failing validation in this client. Pane-layout restore skips them, so a
   * Build or key-information tab left pointing at a finished pipeline is not
   * fetched again on every layout change. A change event for the id still
   * reads it, and any read that finds a record clears the marker. Bounded
   * like the hydration markers.
   */
  readonly unavailablePipelines: Set<string>;
  /** Transcript views on screen, by pipeline: their session keys, newest last. */
  readonly watchedTranscripts: Map<string, string[]>;
  /** Point reads in flight, by pipeline. */
  readonly pipelineReads: Map<string, PipelineRead>;
  /**
   * The detail (heavy, slow-changing fields) each pipeline's point reads last
   * received whole, so the next read can name its fingerprint and be answered
   * without it (`@orkestrator/protocol/build-pipeline-detail`).
   */
  readonly heldDetails: Map<string, HeldDetail>;
  /**
   * The control fingerprint of the record each pipeline's control reads last
   * installed, and that record's revision. A read names it only while the
   * store still holds that revision, so a live answer is laid over the record
   * it describes (`@orkestrator/protocol/build-pipeline-live`, network-bytes
   * 2001).
   */
  readonly heldControls: Map<string, HeldControl>;
}

interface HeldControl {
  fingerprint: string;
  revision: number;
}

const persistenceState = defineScopedSlot<BuildPipelinePersistenceState>(
  "build-pipeline-persistence",
  () => ({
    hydrationGeneration: 0,
    pipelineHydrationGenerations: new Map(),
    projectHydrationGenerations: new Map(),
    pipelineDeletionGenerations: new Map(),
    unavailablePipelines: new Set(),
    watchedTranscripts: new Map(),
    pipelineReads: new Map(),
    heldDetails: new Map(),
    heldControls: new Map(),
  }),
);

function nextHydrationGeneration(state: BuildPipelinePersistenceState): number {
  state.hydrationGeneration += 1;
  return state.hydrationGeneration;
}

function setBoundedGeneration(
  generations: Map<string, number>,
  key: string,
  value: number,
  limit: number,
): void {
  generations.delete(key);
  generations.set(key, value);
  while (generations.size > limit) {
    const oldest = generations.keys().next().value;
    if (oldest === undefined) break;
    generations.delete(oldest);
  }
}

function markPipelineUnavailable(unavailablePipelines: Set<string>, pipelineId: string): void {
  unavailablePipelines.delete(pipelineId);
  unavailablePipelines.add(pipelineId);
  while (unavailablePipelines.size > MAX_PIPELINE_HYDRATION_MARKERS) {
    const oldest = unavailablePipelines.values().next().value;
    if (oldest === undefined) break;
    unavailablePipelines.delete(oldest);
  }
}

/** Whether the last point read of `pipelineId` on `scope`'s node found no usable record. */
export function isBuildPipelineKnownUnavailable(
  pipelineId: string,
  scope: NodeScope = appCommandScope(),
): boolean {
  return persistenceState(scope).unavailablePipelines.has(pipelineId);
}

/** Test seam: forget every unavailable marker of `scope`'s node. */
export function resetBuildPipelineUnavailableMarkersForTests(
  scope: NodeScope = appCommandScope(),
): void {
  persistenceState(scope).unavailablePipelines.clear();
}

function toSnapshot(persisted: PersistedBuildPipeline<BuildPipeline>): BuildPipeline | null {
  // Older remote backends cannot run the storage migration. Backfill only the
  // historical field here; strict pipeline validation still rejects bad reports.
  const raw = persisted.snapshot;
  const snapshot: unknown =
    raw && typeof raw === "object" && raw.structuredReview
      ? { ...raw, structuredReview: backfillLegacyTestResults(raw.structuredReview) }
      : raw;
  if (
    persisted.version !== BUILD_PIPELINE_VERSION ||
    !Number.isSafeInteger(persisted.revision) ||
    persisted.revision < 1 ||
    typeof persisted.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(persisted.updatedAt)) ||
    !isBuildPipeline(snapshot) ||
    snapshot.id !== persisted.id ||
    snapshot.projectId !== persisted.projectId ||
    snapshot.environmentId !== persisted.environmentId
  ) {
    return null;
  }
  return withBuildPipelineFinishedAt(
    { ...snapshot, backendRevision: persisted.revision, controller: "backend" },
    persisted.activityEndedAt ?? null,
  );
}

/**
 * Renderer-only marker on a stored pipeline installed from a list row without
 * its detail (`list_build_pipelines` with `omitDetail`). Views that show
 * detail read the pipeline (`hydrateBuildPipeline`) when they find it, and the
 * point read never names the revision of such a record, so the answer is the
 * whole record rather than `unchanged`.
 */
interface DetailOmittedMarker {
  detailOmitted?: true;
}

/** Whether `pipeline` is a list row stored without its detail. */
export function isBuildPipelineDetailOmitted(pipeline: BuildPipeline | undefined): boolean {
  return (pipeline as (BuildPipeline & DetailOmittedMarker) | undefined)?.detailOmitted === true;
}

/**
 * Renderer-only transcript state carried on a cached session.
 *
 * The backend's control record says which transcript revision is committed
 * (`messageRevision`) and references the stored body; it never embeds it.
 * The renderer attaches the body it fetched as `messages` and remembers which
 * revision that body is, so a newer committed revision is detectable.
 */
interface LoadedTranscriptState {
  loadedMessageRevision?: number;
  transcriptUnavailable?: boolean;
}

type CachedSession = BuildPipeline["sessions"][number] & LoadedTranscriptState;

function loadedRevision(session: CachedSession): number | undefined {
  if (session.messages === undefined) return undefined;
  return session.loadedMessageRevision ?? session.messageRevision ?? 0;
}

/** The transcript cursor a cached session can offer the backend, if it holds a body. */
function transcriptCursor(session: CachedSession): { revision: number; count: number } | null {
  const revision = loadedRevision(session);
  return revision === undefined || !session.messages
    ? null
    : { revision, count: session.messages.length };
}

/** True when the backend has committed transcript content this cached session does not hold. */
export function isBuildPipelineTranscriptStale(
  session: BuildPipeline["sessions"][number] | undefined,
): boolean {
  if (!session) return false;
  const cached = session as CachedSession;
  const committed = cached.messageRevision ?? 0;
  if (cached.messages === undefined) {
    return committed > 0 || (cached.transcript?.messageCount ?? 0) > 0;
  }
  return (
    loadedRevision(cached) !== committed ||
    (cached.transcript !== undefined && cached.messages.length < cached.transcript.messageCount)
  );
}

/** True when the backend reported this session's stored transcript unreadable. */
export function isBuildPipelineTranscriptUnavailable(
  session: BuildPipeline["sessions"][number] | undefined,
): boolean {
  return Boolean((session as CachedSession | undefined)?.transcriptUnavailable);
}

/** Keeps the body (and its revision) this renderer already holds for a session. */
function carryTranscript(local: CachedSession | undefined): LoadedTranscriptState & {
  messages?: unknown[];
} {
  if (!local || local.messages === undefined) return {};
  return { messages: local.messages, loadedMessageRevision: loadedRevision(local) };
}

/**
 * Merges a body-free record (a project list entry, or a plain point read)
 * with the transcript bodies this renderer already holds. A session whose
 * committed revision moved on keeps its old body and old loaded revision, so
 * it reads as stale and the next conditional point read patches it.
 */
function withLocalTranscripts(
  persisted: PersistedBuildPipeline<BuildPipeline> | null,
  local: BuildPipeline | undefined,
): PersistedBuildPipeline<BuildPipeline> | null {
  if (!persisted || !local || !persisted.snapshot || !Array.isArray(persisted.snapshot.sessions)) {
    return persisted;
  }
  const localSessions = new Map<string, CachedSession>(
    local.sessions.map((session) => [session.sessionKey, session]),
  );
  return {
    ...persisted,
    snapshot: {
      ...persisted.snapshot,
      sessions: persisted.snapshot.sessions.map((session) =>
        // A legacy backend still embeds bodies; those are authoritative.
        session.messages !== undefined
          ? session
          : { ...session, ...carryTranscript(localSessions.get(session.sessionKey)) },
      ),
    },
  };
}

type ConditionalPipelineRead = Extract<
  backend.ConditionalBuildPipeline<BuildPipeline>,
  { unchanged: false }
>;

function applyMessagePatches(
  loaded: ConditionalPipelineRead,
  localSessions: Map<string, CachedSession>,
): PersistedBuildPipeline<BuildPipeline> {
  const patches = new Map(loaded.messagePatches.map((patch) => [patch.sessionKey, patch]));
  return {
    ...loaded.record,
    snapshot: {
      ...loaded.record.snapshot,
      sessions: loaded.record.snapshot.sessions.map((session) => {
        const patch = patches.get(session.sessionKey);
        const local = localSessions.get(session.sessionKey);
        // No patch: what this renderer holds is current. Deferred: over the
        // response budget, fetched by a later read. Either way keep it.
        if (!patch || patch.deferred) return { ...session, ...carryTranscript(local) };
        if (patch.unavailable) {
          return { ...session, ...carryTranscript(local), transcriptUnavailable: true };
        }
        const localMessages = local?.messages;
        const canApply =
          local !== undefined &&
          localMessages !== undefined &&
          patch.baseRevision === loadedRevision(local) &&
          patch.baseCount === localMessages.length &&
          patch.startIndex >= 0 &&
          patch.startIndex <= localMessages.length;
        const messages = canApply
          ? [...localMessages.slice(0, patch.startIndex), ...patch.messages]
          : patch.startIndex === 0
            ? patch.messages
            : undefined;
        return messages
          ? { ...session, messages, loadedMessageRevision: patch.revision }
          : { ...session };
      }),
    },
  };
}

type PointRead = backend.ConditionalBuildPipeline<BuildPipeline>;

function holdDetail(state: BuildPipelinePersistenceState, pipelineId: string, held: HeldDetail) {
  const { heldDetails } = state;
  heldDetails.delete(pipelineId);
  heldDetails.set(pipelineId, held);
  while (heldDetails.size > MAX_HELD_DETAILS) {
    const oldest = heldDetails.keys().next().value;
    if (oldest === undefined) break;
    heldDetails.delete(oldest);
  }
}

/**
 * Completes a point read's record with the detail held for it, and records
 * the detail of a record that arrived whole. `refetch` when the backend left
 * out detail this renderer does not hold under that fingerprint (it was
 * evicted, or replaced by a concurrent read): ask again naming none.
 *
 * `sent` is the entry whose fingerprint the read named, captured when it was
 * sent, so a later read replacing the entry cannot change what is merged.
 */
function withHeldDetail(
  state: BuildPipelinePersistenceState,
  pipelineId: string,
  loaded: PointRead,
  sent: HeldDetail | undefined,
): PointRead | "refetch" {
  if (loaded === null) {
    // Deleted: nothing left to hold.
    state.heldDetails.delete(pipelineId);
    return loaded;
  }
  if ("unchanged" in loaded && loaded.unchanged) return loaded;
  if (!("unchanged" in loaded)) {
    // An older backend ignored the fingerprint and sent the whole record
    // without one: there is nothing to hold it under.
    state.heldDetails.delete(pipelineId);
    return loaded;
  }
  const fingerprint = loaded.detailFingerprint;
  if (loaded.detailOmitted) {
    if (!sent || sent.fingerprint !== fingerprint) return "refetch";
    const snapshot = mergeBuildPipelineDetail(loaded.record.snapshot, sent.detail);
    if (!snapshot) return "refetch";
    holdDetail(state, pipelineId, sent);
    return {
      unchanged: false,
      record: { ...loaded.record, snapshot },
      messagePatches: loaded.messagePatches,
      detailFingerprint: fingerprint,
    };
  }
  const detail = fingerprint ? extractBuildPipelineDetail(loaded.record.snapshot) : null;
  if (fingerprint && detail) holdDetail(state, pipelineId, { fingerprint, detail });
  else state.heldDetails.delete(pipelineId);
  return loaded;
}

function holdControl(state: BuildPipelinePersistenceState, pipelineId: string, held: HeldControl) {
  const { heldControls } = state;
  heldControls.delete(pipelineId);
  heldControls.set(pipelineId, held);
  while (heldControls.size > MAX_HELD_DETAILS) {
    const oldest = heldControls.keys().next().value;
    if (oldest === undefined) break;
    heldControls.delete(oldest);
  }
}

/** Test seam: the control fingerprint `scope`'s control reads hold for `pipelineId`. */
export function heldBuildPipelineControlFingerprintForTests(
  pipelineId: string,
  scope: NodeScope = appCommandScope(),
): string | undefined {
  return persistenceState(scope).heldControls.get(pipelineId)?.fingerprint;
}

/** Test seam: the detail fingerprint `scope`'s point reads hold for `pipelineId`. */
export function heldBuildPipelineDetailFingerprintForTests(
  pipelineId: string,
  scope: NodeScope = appCommandScope(),
): string | undefined {
  return persistenceState(scope).heldDetails.get(pipelineId)?.fingerprint;
}

export interface HydrateBuildPipelineOptions {
  /** Served first when the response budget runs out. */
  prioritySessionKey?: string;
  /**
   * Also patch the transcript bodies. Without it the read is control state
   * only: held bodies are kept and read as stale, and a visible transcript
   * asks for its own patch, so a pipeline nobody is reading costs one
   * body-free record per change rather than transcript windows.
   */
  transcripts?: boolean;
  /**
   * Also read when a completed build finished, if the window does not hold it
   * (`buildPipelineFinishedAt`): the record is then asked for whole. Other
   * readers do not show that time, so they keep naming the revision they hold.
   */
  finishTime?: boolean;
}

/**
 * Marks a stage transcript as on screen until the returned function runs.
 * Change events for its pipeline then patch bodies too, with that session
 * first, instead of leaving the view to ask in a second read.
 */
export function watchBuildPipelineTranscript(
  pipelineId: string,
  sessionKey: string,
  scope: NodeScope = appCommandScope(),
): () => void {
  const { watchedTranscripts } = persistenceState(scope);
  const keys = watchedTranscripts.get(pipelineId) ?? [];
  keys.push(sessionKey);
  watchedTranscripts.set(pipelineId, keys);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = watchedTranscripts.get(pipelineId);
    if (!current) return;
    const index = current.lastIndexOf(sessionKey);
    if (index >= 0) current.splice(index, 1);
    if (current.length === 0) watchedTranscripts.delete(pipelineId);
  };
}

/** Read options for a change to `pipelineId`: bodies only while a transcript is on screen. */
export function buildPipelineChangeReadOptions(
  pipelineId: string,
  scope: NodeScope = appCommandScope(),
): HydrateBuildPipelineOptions {
  const prioritySessionKey = persistenceState(scope).watchedTranscripts.get(pipelineId)?.at(-1);
  return prioritySessionKey ? { transcripts: true, prioritySessionKey } : {};
}

function mergeHydrationOptions(
  queued: HydrateBuildPipelineOptions,
  next: HydrateBuildPipelineOptions,
): HydrateBuildPipelineOptions {
  const prioritySessionKey = next.prioritySessionKey ?? queued.prioritySessionKey;
  return {
    ...(prioritySessionKey ? { prioritySessionKey } : {}),
    ...(queued.transcripts || next.transcripts ? { transcripts: true } : {}),
    ...(queued.finishTime || next.finishTime ? { finishTime: true } : {}),
  };
}

/** One node's pipeline reads: its store and slot, held across awaits. */
interface PipelineNode {
  readonly scope: NodeScope;
  readonly store: StoreApi<BuildPipelineState>;
  readonly state: BuildPipelinePersistenceState;
}

function pipelineNode(scope: NodeScope): PipelineNode {
  return { scope, store: scope.store(buildPipelineStore), state: persistenceState(scope) };
}

function startPipelineRead(
  node: PipelineNode,
  pipelineId: string,
  read: PipelineRead,
  options: HydrateBuildPipelineOptions,
): Promise<BuildPipeline | null> {
  const { pipelineReads } = node.state;
  const result = hydrateBuildPipelineOnce(node, pipelineId, undefined, options);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  read.settled = settled;
  pipelineReads.set(pipelineId, read);
  void settled.then(() => {
    if (pipelineReads.get(pipelineId) === read && read.settled === settled && !read.queued) {
      pipelineReads.delete(pipelineId);
    }
  });
  return result;
}

/**
 * Installs one authoritative backend read model into the renderer cache.
 *
 * At most one backend read per pipeline is in flight. A call made while one
 * runs cannot know whether that read saw its change, so it waits for one
 * follow-up read, shared by every caller that arrives in the meantime; a
 * burst of change events costs two reads, not one each.
 */
export function hydrateBuildPipeline(
  pipelineId: string,
  load?: PipelineLoader,
  options: HydrateBuildPipelineOptions = {},
  scope: NodeScope = appCommandScope(),
): Promise<BuildPipeline | null> {
  const node = pipelineNode(scope);
  if (load) return hydrateBuildPipelineOnce(node, pipelineId, load, options);
  const read = node.state.pipelineReads.get(pipelineId);
  if (!read) {
    return startPipelineRead(
      node,
      pipelineId,
      { settled: Promise.resolve(), queued: null },
      options,
    );
  }
  if (read.queued) {
    read.queued.options = mergeHydrationOptions(read.queued.options, options);
    return read.queued.result;
  }
  const queued: NonNullable<PipelineRead["queued"]> = {
    options,
    result: read.settled.then(() => {
      read.queued = null;
      return startPipelineRead(node, pipelineId, read, queued.options);
    }),
  };
  read.queued = queued;
  return queued.result;
}

async function hydrateBuildPipelineOnce(
  node: PipelineNode,
  pipelineId: string,
  load: PipelineLoader | undefined,
  options: HydrateBuildPipelineOptions,
): Promise<BuildPipeline | null> {
  const { store, state } = node;
  const { pipelineHydrationGenerations, pipelineDeletionGenerations, unavailablePipelines } = state;
  const reads = pipelineReadsApi(node.scope);
  const generation = nextHydrationGeneration(state);
  setBoundedGeneration(
    pipelineHydrationGenerations,
    pipelineId,
    generation,
    MAX_PIPELINE_HYDRATION_MARKERS,
  );
  const localBefore = store.getState().pipelines.get(pipelineId);
  const localSessions = new Map<string, CachedSession>(
    localBefore?.sessions.map((session) => [session.sessionKey, session]) ?? [],
  );
  // A list row held without its detail is not "the record at that revision":
  // naming its revision would answer `unchanged` and leave the detail out. The
  // same goes for a finish time the caller needs and the window does not hold.
  const knownRevision =
    isBuildPipelineDetailOmitted(localBefore) ||
    (options.finishTime &&
      localBefore?.phase === "complete" &&
      buildPipelineFinishedAt(localBefore) === undefined)
      ? undefined
      : localBefore?.backendRevision;
  // A control read names the control fingerprint it holds while the store
  // still holds the record that fingerprint describes (network-bytes 2001).
  const heldControl = state.heldControls.get(pipelineId);
  const sentControl =
    !options.transcripts &&
    heldControl &&
    knownRevision !== undefined &&
    knownRevision === heldControl.revision
      ? heldControl
      : undefined;
  /** The control fingerprint the installed answer carries, when it carries one. */
  let answeredControl: string | undefined;
  const pointRead = (
    held: HeldDetail | undefined,
    control: HeldControl | undefined,
  ): Promise<PointRead | backend.BuildPipelineLiveAnswer> =>
    !options.transcripts
      ? reads.getBuildPipelineLive<BuildPipeline>(
          pipelineId,
          knownRevision,
          held?.fingerprint ?? "",
          control?.fingerprint ?? "",
        )
      : reads.getBuildPipelineConditional<BuildPipeline>(
          pipelineId,
          knownRevision,
          Object.fromEntries(
            [...localSessions].flatMap(([sessionKey, session]) => {
              const cursor = transcriptCursor(session);
              return cursor ? [[sessionKey, cursor]] : [];
            }),
          ),
          options.prioritySessionKey,
          held?.fingerprint ?? "",
        );
  /**
   * A live answer laid over the record the store holds, as the record the
   * backend would have sent; `null` when the store no longer holds the record
   * the fingerprint describes, which asks again for the whole control record.
   */
  const withLiveFields = (answer: backend.BuildPipelineLiveAnswer): PointRead => {
    const local = store.getState().pipelines.get(pipelineId);
    if (
      !local ||
      !sentControl ||
      answer.controlFingerprint !== sentControl.fingerprint ||
      local.backendRevision !== sentControl.revision ||
      isBuildPipelineDetailOmitted(local)
    ) {
      return null;
    }
    const snapshot = applyBuildPipelineLive(local, answer.live);
    if (!snapshot) return null;
    answeredControl = answer.controlFingerprint;
    return {
      unchanged: false,
      record: {
        version: BUILD_PIPELINE_VERSION,
        id: local.id,
        projectId: local.projectId,
        environmentId: local.environmentId,
        // Not kept by the store (`toSnapshot` checks only that it parses).
        updatedAt: new Date(0).toISOString(),
        activityEndedAt: buildPipelineFinishedAt(local) ?? undefined,
        revision: answer.revision,
        snapshot: { ...snapshot, backendRevision: answer.revision },
      },
      messagePatches: [],
    };
  };
  const readWithDetail = async (): Promise<PointRead> => {
    const held = state.heldDetails.get(pipelineId);
    const answer = await pointRead(held, sentControl);
    if (isBuildPipelineLiveAnswer(answer)) {
      const laid = withLiveFields(answer);
      if (laid) return laid;
    }
    const firstAnswer = isBuildPipelineLiveAnswer(answer)
      ? await pointRead(held, undefined)
      : answer;
    if (isBuildPipelineLiveAnswer(firstAnswer)) {
      throw new Error("Invalid get_build_pipeline response");
    }
    const first = withHeldDetail(state, pipelineId, firstAnswer, held);
    if (first !== "refetch") {
      answeredControl = controlFingerprintOf(firstAnswer);
      return first;
    }
    const wholeAnswer = await pointRead(undefined, undefined);
    if (isBuildPipelineLiveAnswer(wholeAnswer)) {
      throw new Error("Invalid get_build_pipeline response");
    }
    const whole = withHeldDetail(state, pipelineId, wholeAnswer, undefined);
    if (whole === "refetch") throw new Error("Invalid get_build_pipeline response");
    answeredControl = controlFingerprintOf(wholeAnswer);
    return whole;
  };
  const loaded = load ? await load(pipelineId) : await readWithDetail();
  if (loaded && "unchanged" in loaded && loaded.unchanged) {
    unavailablePipelines.delete(pipelineId);
    return store.getState().pipelines.get(pipelineId) ?? null;
  }
  let persisted: PersistedBuildPipeline<BuildPipeline> | null;
  if (loaded && "unchanged" in loaded && loaded.unchanged === false) {
    const invalidPatch = loaded.messagePatches.some((patch) => {
      if (patch.startIndex === 0 || patch.deferred || patch.unavailable) return false;
      const local = localSessions.get(patch.sessionKey);
      return (
        !local ||
        local.messages === undefined ||
        patch.baseRevision !== loadedRevision(local) ||
        patch.baseCount !== local.messages.length ||
        patch.startIndex < 0 ||
        patch.startIndex > local.messages.length
      );
    });
    if (invalidPatch) {
      // Ask again naming no bodies (and no detail): every stale session comes back whole.
      const answer = await reads.getBuildPipelineConditional<BuildPipeline>(
        pipelineId,
        undefined,
        {},
        options.prioritySessionKey,
        "",
      );
      const full = withHeldDetail(state, pipelineId, answer, undefined);
      if (full === "refetch") throw new Error("Invalid get_build_pipeline response");
      if (full && "unchanged" in full && full.unchanged) {
        return store.getState().pipelines.get(pipelineId) ?? null;
      }
      persisted =
        full && "unchanged" in full
          ? applyMessagePatches(full, new Map())
          : (full as PersistedBuildPipeline<BuildPipeline> | null);
    } else {
      persisted = applyMessagePatches(loaded, localSessions);
    }
  } else {
    persisted = withLocalTranscripts(
      loaded as PersistedBuildPipeline<BuildPipeline> | null,
      localBefore,
    );
  }
  if (pipelineHydrationGenerations.get(pipelineId) !== generation) {
    return store.getState().pipelines.get(pipelineId) ?? null;
  }
  if (!persisted || persisted.id !== pipelineId) {
    setBoundedGeneration(
      pipelineDeletionGenerations,
      pipelineId,
      generation,
      MAX_PIPELINE_HYDRATION_MARKERS,
    );
    markPipelineUnavailable(unavailablePipelines, pipelineId);
    return null;
  }
  const snapshot = toSnapshot(persisted);
  if (!snapshot) {
    setBoundedGeneration(
      pipelineDeletionGenerations,
      pipelineId,
      generation,
      MAX_PIPELINE_HYDRATION_MARKERS,
    );
    markPipelineUnavailable(unavailablePipelines, pipelineId);
    return null;
  }
  const local = store.getState().pipelines.get(pipelineId);
  unavailablePipelines.delete(pipelineId);
  if (local && local.backendRevision > snapshot.backendRevision) return local;
  store.getState().replacePipeline(snapshot);
  if (answeredControl) {
    holdControl(state, pipelineId, {
      fingerprint: answeredControl,
      revision: snapshot.backendRevision,
    });
  } else {
    state.heldControls.delete(pipelineId);
  }
  return snapshot;
}

function controlFingerprintOf(answer: PointRead): string | undefined {
  return answer && "unchanged" in answer && answer.unchanged === false
    ? answer.controlFingerprint
    : undefined;
}

/**
 * What a list row installs. A row sent whole is the record. A row without its
 * detail gets back the detail a point read last held under the same
 * fingerprint, which makes it the whole record again; failing that, a stored
 * whole record is kept while a newer one is fetched (`refresh-local`). A
 * record at the same or a newer revision needs no refresh (`keep-local`).
 * Without held detail, the row is stored marked as lacking it.
 */
function withListDetail(
  state: BuildPipelinePersistenceState,
  entry: backend.BuildPipelineListRow<BuildPipeline>,
  local: BuildPipeline | undefined,
):
  | { record: PersistedBuildPipeline<BuildPipeline>; detailOmitted: boolean }
  | "keep-local"
  | "refresh-local" {
  const { detailOmitted, detailFingerprint, ...record } = entry;
  if (detailOmitted !== true) return { record, detailOmitted: false };
  const held = state.heldDetails.get(entry.id);
  if (held && detailFingerprint !== undefined && held.fingerprint === detailFingerprint) {
    const snapshot = mergeBuildPipelineDetail(record.snapshot, held.detail);
    if (snapshot) return { record: { ...record, snapshot }, detailOmitted: false };
  }
  if (!local || isBuildPipelineDetailOmitted(local)) {
    return { record, detailOmitted: true };
  }
  if (local.backendRevision >= entry.revision) return "keep-local";
  // Keep the whole record and its revision until the point read lands.
  // A failed or pending refresh leaves the open views mounted, and a later
  // list read can still detect that the held detail needs refreshing.
  return "refresh-local";
}

/** Replaces the project projection with backend snapshots. */
export function hydrateBuildPipelinesForProject(
  projectId: string,
  list?: PipelineListLoader,
  scope: NodeScope = appCommandScope(),
): Promise<BuildPipeline[]> {
  const node = pipelineNode(scope);
  return hydrationActivity.track(() => restoreBuildPipelinesForProject(node, projectId, list));
}

async function restoreBuildPipelinesForProject(
  node: PipelineNode,
  projectId: string,
  list?: PipelineListLoader,
): Promise<BuildPipeline[]> {
  const { store, state } = node;
  const { projectHydrationGenerations, pipelineDeletionGenerations, unavailablePipelines } = state;
  const generation = nextHydrationGeneration(state);
  setBoundedGeneration(
    projectHydrationGenerations,
    projectId,
    generation,
    MAX_PROJECT_HYDRATION_MARKERS,
  );
  const projectPipelines = () =>
    Array.from(store.getState().pipelines.values()).filter(
      (pipeline) => pipeline.projectId === projectId,
    );
  // A reload opening its sealed list cache fills the pipelines and the
  // revision this read names (bounded; at once when there is nothing to open).
  const opening = list ? null : listCacheOpening(node.scope);
  if (opening) await opening;
  const localBefore = projectPipelines();
  const clearEpoch = listCacheClearEpoch(node.scope.nodeId);
  const tokensBefore = pipelineListTokens(localBefore);
  const known = listPartRevisionFor(node.scope, "pipeline", projectId, tokensBefore);
  // After a protected clear, a delta may only reuse rows that an authorized
  // list read confirmed after that clear.
  const reuseLocalRows = clearEpoch === 0 || known !== null;
  const knownRevisions: Record<string, number> = reuseLocalRows
    ? Object.fromEntries(localBefore.map((pipeline) => [pipeline.id, pipeline.backendRevision]))
    : {};
  const read = list
    ? null
    : await pipelineReadsApi(node.scope).listBuildPipelinesConditional<BuildPipeline>(
        projectId,
        knownRevisions,
        {
          // Lists show no detail; a view that does reads the pipeline itself.
          omitDetail: true,
          // The revision this project's pipelines were read at, while the
          // store still holds them: an unchanged list answers without a body
          // (plan item 2005, PL-1). Unknown, it learns the revision.
          known: known ?? UNKNOWN_LIST_REVISION,
        },
      );
  if (projectHydrationGenerations.get(projectId) !== generation) {
    return projectPipelines();
  }
  if (read?.unchanged) {
    // Authoritative: the backend's list is the one these pipelines were read
    // at. Kept as they are, and still tied to that revision.
    const current = projectPipelines();
    const tokens = pipelineListTokens(current);
    const same =
      tokens.length === tokensBefore.length && tokens.every((t, i) => t === tokensBefore[i]);
    recordListPart(
      node.scope,
      "pipeline",
      projectId,
      same ? read.knowledge : null,
      tokens,
      clearEpoch,
    );
    for (const pipeline of current) unavailablePipelines.delete(pipeline.id);
    return current;
  }
  const conditional = read && !read.unchanged ? read : null;
  const persisted: Array<backend.BuildPipelineListRow<BuildPipeline>> = list
    ? await list(projectId)
    : conditional!.records;
  if (list && projectHydrationGenerations.get(projectId) !== generation) {
    return projectPipelines();
  }
  if (!Array.isArray(persisted)) return [];
  const restored: BuildPipeline[] = [];
  const refresh: string[] = [];
  for (const entry of persisted) {
    if (entry.projectId !== projectId) continue;
    // A point read that observed this record missing after the list request
    // began is newer authority. Skipping the stale list entry prevents a slow
    // project hydration from resurrecting a pipeline deleted in the meantime.
    if ((pipelineDeletionGenerations.get(entry.id) ?? 0) > generation) continue;
    const local = store.getState().pipelines.get(entry.id);
    const row = reuseLocalRows
      ? withListDetail(state, entry, local)
      : { record: entry, detailOmitted: entry.detailOmitted === true };
    if (row === "keep-local" || row === "refresh-local") {
      if (row === "refresh-local") refresh.push(entry.id);
      unavailablePipelines.delete(entry.id);
      restored.push(local!);
      continue;
    }
    // List entries are control state only; keep the transcript bodies this
    // renderer already fetched rather than blanking every open build tab.
    const merged = withLocalTranscripts(row.record, local);
    const converted = merged ? toSnapshot(merged) : null;
    if (!converted) continue;
    const snapshot: BuildPipeline = row.detailOmitted
      ? ({ ...converted, detailOmitted: true } as BuildPipeline & DetailOmittedMarker)
      : converted;
    unavailablePipelines.delete(snapshot.id);
    if (!local || local.backendRevision <= snapshot.backendRevision) {
      store.getState().replacePipeline(snapshot);
      restored.push(snapshot);
    } else {
      restored.push(local);
    }
  }
  if (conditional) {
    const liveIds = new Set(conditional.ids);
    for (const local of localBefore) {
      if (liveIds.has(local.id) && !restored.some((entry) => entry.id === local.id)) {
        restored.push(local);
      }
    }
    // The revision describes the store's pipelines only when they are exactly
    // the answer: its ids, each at the revision it was answered or known at.
    const answered = new Map(conditional.records.map((entry) => [entry.id, entry.revision]));
    const expected = pipelineListTokens(
      conditional.ids.map((id) => ({
        id,
        backendRevision: answered.get(id) ?? knownRevisions[id] ?? -1,
      })),
    );
    const tokens = pipelineListTokens(projectPipelines());
    const exact = tokens.length === expected.length && tokens.every((t, i) => t === expected[i]);
    recordListPart(
      node.scope,
      "pipeline",
      projectId,
      exact ? (conditional.knowledge ?? null) : null,
      tokens,
      clearEpoch,
    );
  }
  for (const pipelineId of refresh) {
    void hydrateBuildPipeline(
      pipelineId,
      undefined,
      buildPipelineChangeReadOptions(pipelineId, node.scope),
      node.scope,
    ).catch(() => undefined);
  }
  return restored;
}
