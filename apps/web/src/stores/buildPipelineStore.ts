import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import { scopedStoreHook } from "@/lib/node-scope/scoped-store";
import {
  BUILD_PIPELINE_VERSION,
  isActiveBuildPhase,
  isBuildPipeline,
  isWorkingBuildPipeline,
  type BuildPhase,
  type BuildPipeline,
  type BuildPipelineSource,
  type CompletionCommentStatus,
  type PipelineFailureContext,
  type PipelineFailureKind,
  type PipelinePromptAttempt,
  type PipelineReconnectAttempt,
  type PipelineSession,
  type PipelineSessionPhase,
  type ResumableBuildPhase,
} from "@orkestrator/protocol/build-pipeline";

export { BUILD_PIPELINE_VERSION, isActiveBuildPhase, isBuildPipeline, isWorkingBuildPipeline };
export type {
  BuildPhase,
  BuildPipeline,
  BuildPipelineSource,
  CompletionCommentStatus,
  PipelineFailureContext,
  PipelineFailureKind,
  PipelinePromptAttempt,
  PipelineReconnectAttempt,
  PipelineSession,
  PipelineSessionPhase,
  ResumableBuildPhase,
};

/**
 * Renderer-only: when a completed build finished, copied from its stored
 * envelope (`activityEndedAt`), which the snapshot itself does not carry.
 * `null` when the envelope was read and has no time, as for a build finished
 * under an older version; absent when only a snapshot has been seen, as in the
 * answer to a control action.
 */
interface FinishTimeMarker {
  finishedAt?: string | null;
}

export function buildPipelineFinishedAt(
  pipeline: BuildPipeline | undefined,
): string | null | undefined {
  return (pipeline as (BuildPipeline & FinishTimeMarker) | undefined)?.finishedAt;
}

/** `pipeline` with its finish time, kept only while the build is complete. */
export function withBuildPipelineFinishedAt(
  pipeline: BuildPipeline,
  finishedAt: string | null | undefined,
): BuildPipeline {
  if (pipeline.phase !== "complete" || finishedAt === undefined) return pipeline;
  return { ...pipeline, finishedAt } as BuildPipeline & FinishTimeMarker;
}

export interface BuildPipelineState {
  /** Backend snapshots cached for rendering; never authored by this store. */
  pipelines: Map<string, BuildPipeline>;
  buildEnvironmentIds: Set<string>;
  /**
   * Environments whose pipeline is in an in-flight agent phase (not setup,
   * stalled, paused, or terminal). O(1) sidebar lookup; rebuilt with the
   * pipeline map so it cannot drift from replace/remove.
   */
  activeBuildEnvironmentIds: Set<string>;
  /**
   * Renderer-only stage selection shared by the build tab and shell info pane.
   * Agent stages use their SDK session id; backend validation uses a namespaced
   * synthetic id because it has no agent session.
   */
  viewedSessionIds: Map<string, string>;

  /** The only insertion/update path: replace with an authoritative snapshot. */
  replacePipeline: (pipeline: BuildPipeline) => void;
  /** Projection cleanup after an authoritative delete/resource reconciliation. */
  removePipeline: (pipelineId: string) => void;
  removePipelinesForTask: (taskId: string) => void;
  removePipelinesForEnvironment: (environmentId: string) => void;
  setViewedSessionId: (pipelineId: string, sessionId: string | null) => void;

  getPipelineByTaskId: (taskId: string) => BuildPipeline | undefined;
  getPipelineForGitHubIssue: (
    repositoryOwner: string,
    repositoryName: string,
    issueNumber: number,
    activeOnly?: boolean,
  ) => BuildPipeline | undefined;
  getPipelineById: (id: string) => BuildPipeline | undefined;
  getActivePipelineForEnvironment: (environmentId: string) => BuildPipeline | undefined;
  isBuildEnvironment: (environmentId: string) => boolean;
}

function environmentIds(pipelines: ReadonlyMap<string, BuildPipeline>): Set<string> {
  const ids = new Set<string>();
  for (const pipeline of pipelines.values()) {
    if (pipeline.environmentId) ids.add(pipeline.environmentId);
  }
  return ids;
}

function activeEnvironmentIds(pipelines: ReadonlyMap<string, BuildPipeline>): Set<string> {
  const ids = new Set<string>();
  for (const pipeline of pipelines.values()) {
    if (pipeline.environmentId && isWorkingBuildPipeline(pipeline)) {
      ids.add(pipeline.environmentId);
    }
  }
  return ids;
}

function sameMembers(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const id of left) if (!right.has(id)) return false;
  return true;
}

/**
 * The derived id Sets keep their identity while membership is unchanged, so a
 * progress write on a running pipeline does not re-render (and re-sort) every
 * subscriber of the Sets, such as the sidebar (efficiency finding R-6).
 */
function pipelineProjection(
  pipelines: Map<string, BuildPipeline>,
  previous: Pick<BuildPipelineState, "buildEnvironmentIds" | "activeBuildEnvironmentIds">,
) {
  const buildEnvironmentIds = environmentIds(pipelines);
  const activeBuildEnvironmentIds = activeEnvironmentIds(pipelines);
  return {
    pipelines,
    buildEnvironmentIds: sameMembers(buildEnvironmentIds, previous.buildEnvironmentIds)
      ? previous.buildEnvironmentIds
      : buildEnvironmentIds,
    activeBuildEnvironmentIds: sameMembers(
      activeBuildEnvironmentIds,
      previous.activeBuildEnvironmentIds,
    )
      ? previous.activeBuildEnvironmentIds
      : activeBuildEnvironmentIds,
  };
}

function without(
  pipelines: ReadonlyMap<string, BuildPipeline>,
  predicate: (pipeline: BuildPipeline) => boolean,
): Map<string, BuildPipeline> {
  return new Map(Array.from(pipelines).filter(([, pipeline]) => !predicate(pipeline)));
}

/**
 * The renderer's projection of backend-owned build pipelines, per node: a
 * pipeline belongs to the node that runs it (plan item 3011).
 */
export const buildPipelineStore = defineScopedStore<BuildPipelineState>(
  "build-pipeline",
  () => (set, get) => ({
    pipelines: new Map(),
    buildEnvironmentIds: new Set(),
    activeBuildEnvironmentIds: new Set(),
    viewedSessionIds: new Map(),

    replacePipeline: (incoming) => {
      const pipeline: unknown = incoming;
      if (!isBuildPipeline(pipeline)) {
        throw new Error("Invalid backend build pipeline snapshot");
      }
      set((state) => {
        const current = state.pipelines.get(pipeline.id);
        if (current && current.backendRevision > pipeline.backendRevision) {
          return state;
        }
        const pipelines = new Map(state.pipelines);
        // Control actions and list refreshes carry the authoritative state but
        // omit transcript bodies. Preserve any locally loaded body by session
        // key; its loaded revision lets the view detect a newer backend body.
        const held = new Map(
          current?.sessions.map((session) => [session.sessionKey, session]) ?? [],
        );
        let carried = false;
        const sessions = pipeline.sessions.map((session) => {
          if (session.messages !== undefined) return session;
          const previous = held.get(session.sessionKey);
          if (!previous || previous.messages === undefined) return session;
          carried = true;
          const loadedMessageRevision =
            (previous as typeof previous & { loadedMessageRevision?: number })
              .loadedMessageRevision ??
            previous.messageRevision ??
            0;
          return { ...session, messages: previous.messages, loadedMessageRevision };
        });
        // A control action's answer has no envelope: keep the finish time
        // already read for the same completion.
        const merged = withBuildPipelineFinishedAt(
          carried ? { ...pipeline, sessions } : pipeline,
          buildPipelineFinishedAt(pipeline) === undefined &&
            current?.phase === "complete" &&
            current.completionRevision === pipeline.completionRevision
            ? buildPipelineFinishedAt(current)
            : undefined,
        );
        pipelines.set(pipeline.id, merged);
        return pipelineProjection(pipelines, state);
      });
    },

    removePipeline: (pipelineId) =>
      set((state) => {
        if (!state.pipelines.has(pipelineId)) return state;
        const pipelines = new Map(state.pipelines);
        pipelines.delete(pipelineId);
        const viewedSessionIds = new Map(state.viewedSessionIds);
        viewedSessionIds.delete(pipelineId);
        return {
          ...pipelineProjection(pipelines, state),
          viewedSessionIds,
        };
      }),

    removePipelinesForTask: (taskId) =>
      set((state) => {
        const pipelines = without(state.pipelines, (pipeline) => pipeline.taskId === taskId);
        if (pipelines.size === state.pipelines.size) return state;
        const viewedSessionIds = new Map(
          Array.from(state.viewedSessionIds).filter(([pipelineId]) => pipelines.has(pipelineId)),
        );
        return {
          ...pipelineProjection(pipelines, state),
          viewedSessionIds,
        };
      }),

    removePipelinesForEnvironment: (environmentId) =>
      set((state) => {
        const pipelines = without(
          state.pipelines,
          (pipeline) => pipeline.environmentId === environmentId,
        );
        if (pipelines.size === state.pipelines.size) return state;
        const viewedSessionIds = new Map(
          Array.from(state.viewedSessionIds).filter(([pipelineId]) => pipelines.has(pipelineId)),
        );
        return {
          ...pipelineProjection(pipelines, state),
          viewedSessionIds,
        };
      }),

    setViewedSessionId: (pipelineId, sessionId) =>
      set((state) => {
        if (state.viewedSessionIds.get(pipelineId) === sessionId) return state;
        const viewedSessionIds = new Map(state.viewedSessionIds);
        if (sessionId) viewedSessionIds.set(pipelineId, sessionId);
        else viewedSessionIds.delete(pipelineId);
        return { viewedSessionIds };
      }),

    getPipelineByTaskId: (taskId) =>
      Array.from(get().pipelines.values()).find((pipeline) => pipeline.taskId === taskId),

    getPipelineForGitHubIssue: (repositoryOwner, repositoryName, issueNumber, activeOnly = false) =>
      Array.from(get().pipelines.values()).find(
        (pipeline) =>
          pipeline.source?.type === "github" &&
          pipeline.source.repositoryOwner === repositoryOwner &&
          pipeline.source.repositoryName === repositoryName &&
          pipeline.source.issueNumber === issueNumber &&
          (!activeOnly || isActiveBuildPhase(pipeline.phase)),
      ),

    getPipelineById: (id) => get().pipelines.get(id),

    getActivePipelineForEnvironment: (environmentId) => {
      for (const pipeline of get().pipelines.values()) {
        if (pipeline.environmentId === environmentId && isActiveBuildPhase(pipeline.phase)) {
          return pipeline;
        }
      }
      return undefined;
    },

    isBuildEnvironment: (environmentId) => get().buildEnvironmentIds.has(environmentId),
  }),
);

/** Reads the nearest node scope's pipelines; other code uses `scope.store(buildPipelineStore)`. */
export const useBuildPipelineStore = scopedStoreHook(buildPipelineStore);
