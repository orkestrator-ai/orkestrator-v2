/**
 * The real key information and long check hosts over one pipeline held in
 * memory, for tests of what the agent tools server gives each caller.
 */
import type {
  BuildPipeline,
  BuildPhase,
  PipelineSession,
} from "@orkestrator/protocol/build-pipeline";
import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";
import type { PersistedBuildPipeline } from "../models.js";
import { createBuildPipelineKeyInformationHost } from "./key-information.js";
import { createBuildPipelineLongCheckHost } from "./long-checks.js";

const STARTED_AT = "2026-11-01T10:00:00.000Z";

/** A pipeline whose only session runs `stage`, with its result turn as `resultKey`. */
export function stageToolsWorld(input: {
  environmentId: string;
  projectId: string;
  phase: BuildPhase;
  stage: PipelineSession["phase"];
  resultKey?: string;
}) {
  const sessionKey = `pipeline-1:${input.stage}:0:session`;
  let current: BuildPipeline = {
    id: "pipeline-1",
    taskId: "task-1",
    projectId: input.projectId,
    environmentId: input.environmentId,
    environmentType: "local",
    agentType: "claude",
    phase: input.phase,
    sessions: [
      {
        phase: input.stage,
        iteration: 0,
        sessionKey,
        sdkSessionId: "sdk-session",
        status: "running",
        startedAt: STARTED_AT,
        label: input.stage,
        detachedLongChecksAllowed: true,
        ...(input.resultKey ? { structuredRequestId: input.resultKey } : {}),
      },
    ],
    currentSessionIndex: 0,
    iteration: 0,
    maxIterations: 3,
    createdAt: STARTED_AT,
    taskTitle: "Stage tools",
    taskSnapshot: {
      title: "Stage tools",
      description: "",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
    backendRevision: 1,
    controller: "backend",
  };
  const deps = {
    listPipelines: async () => [
      {
        version: 1,
        id: current.id,
        projectId: current.projectId,
        environmentId: current.environmentId,
        snapshot: current as unknown as Record<string, unknown>,
        updatedAt: current.createdAt,
        revision: current.backendRevision,
      } as PersistedBuildPipeline,
    ],
    mutate: async (
      _pipelineId: string,
      mutation: (candidate: BuildPipeline) => void | Promise<void>,
    ) => {
      const next = structuredClone(current);
      await mutation(next);
      next.backendRevision += 1;
      current = next;
      return current;
    },
  };
  return {
    keyInformation: createBuildPipelineKeyInformationHost(deps),
    longChecks: createBuildPipelineLongCheckHost({
      ...deps,
      invoke: async () => {
        throw new Error("unexpected long check work");
      },
      assertExecutionAllowed: async () => {},
    }),
    workerTabId: pipelineWorkerTabId(sessionKey),
    get pipeline() {
      return current;
    },
  };
}
