import { coordinatorApi } from "@/lib/node-scope/domains/coordinator";
/**
 * One-request launches: the renderer states what the user chose and the
 * backend fills the saved defaults, owns every step and compensates failures.
 * A failed launch, an unknown command included, is the caller's ordinary error.
 */
import type { BuildPipeline as BackendBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { LaunchBuildPipelineInput } from "@orkestrator/protocol/build-pipeline-defaults";
import type {
  StartFeaturePlanBuildInput,
  StartFeaturePlanBuildResult,
} from "@orkestrator/protocol/feature-build";
import type {
  LaunchMultiReviewActionInput,
  MultiReviewActionResult,
  MultiReviewModelSelection,
} from "@orkestrator/protocol/multi-review";
import { pipelines } from "@/lib/node-scope/domains/pipelines";
import { isBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { createBuildPipelinesApi } from "./build-pipelines";
import { commandBackendClient, machineBackendClient, type BackendClient } from "./client";

/** The rows and automation a plain Multi Review click runs, as the backend resolved them. */
export interface MultiReviewLaunchDefaultRows {
  reviewers: MultiReviewModelSelection[];
  reviewModel: MultiReviewModelSelection;
  addressFindingsModel: MultiReviewModelSelection;
  autoAddressFindings: boolean;
  autoPr: boolean;
}

/**
 * This file's commands on `client`'s node (plan item 3002). A scoped store or
 * service passes its own node's client; the named exports below are this
 * over the window's command scope.
 */
export function createLaunchesApi(client: BackendClient) {
  /** The Build button: the ticket and only the choices the user made. */
  async function launchBuildPipeline(
    input: LaunchBuildPipelineInput,
    nodeId: string | null = null,
  ): Promise<BackendBuildPipeline> {
    if (input.source?.type === "kanban" || input.source?.type === "linear") {
      const requestId = crypto.randomUUID();
      const api = pipelines(client);
      try {
        return await api.admit_ticket_build({ nodeId, requestId, input: { ...input } });
      } catch (error) {
        // Reconnect only to this request. A conflict must never hand off
        // navigation to an unrelated pipeline or run the launch again.
        const receipt = await api
          .get_ticket_admission({
            nodeId,
            projectId: input.projectId,
            kind: input.source.type,
            ticketId: input.taskId,
            requestId,
          })
          .catch(() => null);
        if (receipt?.state === "unknown")
          throw new Error("Build outcome unknown. Check the owning machine before retrying.");
        if (
          !receipt?.pipelineId ||
          receipt.state === "failed" ||
          receipt.nodeId !== (nodeId ?? receipt.installationId) ||
          receipt.projectId !== input.projectId
        )
          throw error;
        const target = nodeId === null ? client : machineBackendClient(client, nodeId);
        const stored = await createBuildPipelinesApi(target).getBuildPipeline(receipt.pipelineId);
        const pipeline = stored?.snapshot;
        if (
          !isBuildPipeline(pipeline) ||
          pipeline.projectId !== input.projectId ||
          pipeline.id !== receipt.pipelineId ||
          pipeline.taskId !== input.taskId ||
          pipeline.phase === "failed"
        )
          throw error;
        return pipeline;
      }
    }
    return pipelines(client).launch_build_pipeline({ ...input });
  }

  /** The Features view's Build: the backend claims, creates the ticket and starts. */
  async function startFeaturePlanBuild(
    input: StartFeaturePlanBuildInput,
  ): Promise<StartFeaturePlanBuildResult> {
    return pipelines(client).start_feature_plan_build({ ...input });
  }

  /**
   * The Multi Review button. `input.requestId` also reserves the workflow id, so
   * a retry after a lost answer reattaches instead of starting a second review.
   */
  async function launchMultiReview(
    input: LaunchMultiReviewActionInput,
  ): Promise<MultiReviewActionResult> {
    return coordinatorApi(client).launch_multi_review({
      input: { ...input },
      reservedId: input.requestId,
    }) as Promise<MultiReviewActionResult>;
  }

  /**
   * What a plain Multi Review click on `environmentId` runs, resolved by that
   * environment's node from its saved settings and its own model catalogue.
   */
  async function getMultiReviewLaunchDefaults(
    environmentId: string,
  ): Promise<MultiReviewLaunchDefaultRows> {
    return coordinatorApi(client).get_multi_review_launch_defaults({
      environmentId,
    }) as Promise<MultiReviewLaunchDefaultRows>;
  }

  return {
    launchBuildPipeline,
    startFeaturePlanBuild,
    launchMultiReview,
    getMultiReviewLaunchDefaults,
  };
}

export type LaunchesApi = ReturnType<typeof createLaunchesApi>;

/** The window's command-scope binding (the counted shim, plan item 3002). */
export const {
  launchBuildPipeline,
  startFeaturePlanBuild,
  launchMultiReview,
  getMultiReviewLaunchDefaults,
} = createLaunchesApi(commandBackendClient);
