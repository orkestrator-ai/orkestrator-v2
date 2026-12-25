/**
 * Every `pipelines` command (plan item 7007;
 * docs/architecture/version-compatibility.md): build pipeline launches, controls and reads
 * (`apps/backend/src/core/commands/registry-build.ts`) and the workflow result transport's
 * operational surface (`apps/backend/src/core/commands/registry-workflow-results.ts`).
 *
 * Argument rules:
 *
 * - Every key a handler reads is declared: a defined command drops undeclared
 *   keys before the handler runs.
 * - A key the handler reads with `asString`/`asNonBlankString` is
 *   `Schema.String` (the schema's text is the helper's, `Expected pipelineId
 *   to be a string`; the handler still trims and refuses a blank one), and
 *   `asRequiredBoolean` keys are `Schema.Boolean`.
 * - A key read leniently, or validated by a protocol guard with its own
 *   message (the start requests, a restart selection, the conditional-read
 *   keys), is `optionalKey(Unknown)`: nothing accepted today is refused and
 *   every message is unchanged.
 *
 * Browser-safe.
 */
import { TICKET_PRIORITIES } from "../../../ticket-priority.js";
import { PIPELINE_TEST_ORDERS } from "../../../pipeline-test-order.js";
import { REVIEW_TEST_COVERAGE_MODES } from "../../../review-test-coverage.js";
import { ListKeptTestResultsSchema } from "../../../kept-test-results.js";
import { ListRecentWorkResultSchema, WORK_KINDS } from "../../../work-history.js";
import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { OperationStatusSchema } from "../../operation-status.js";
import { mutableArray } from "../../model-schema.js";
import { KanbanTaskSchema } from "../kanban/schemas.js";
import { ClientEnvironmentSchema } from "../environments/models.js";
import { NullableProjectionSchema } from "../native-sessions/schemas.js";
import { pipelinesDomain } from "./domain.js";
import {
  BuildPipelineSchema,
  CodeRewindPreviewSchema,
  CreateDebugBuildResultSchema,
  CreateFeatureBuildResultSchema,
  GetBuildPipelineResultSchema,
  ListBuildPipelinesResultSchema,
  PipelineWorkerTranscriptSchema,
  RemoveQueuedBuildPipelineMessageResultSchema,
  StartFeaturePlanBuildResultSchema,
  SteerBuildPipelineResultSchema,
  SteerQueuedBuildPipelineMessageResultSchema,
  WorkflowResultMetricsResultSchema,
  WorkflowResultToolsSettingsSchema,
} from "./schemas.js";

import {
  AutoPipelineTicketSchema,
  AutoPipelineDraftSchema,
  AutoPipelineSourcesSchema,
  AutoPipelineStateSchema,
  AutoPipelineEditsSchema,
} from "../../../auto-pipeline.js";

export const autoPipelineSourcesCommand = defineCommand({
  domain: pipelinesDomain,
  name: "auto_pipeline_sources",
  critical: [],
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ environmentId: Schema.String }),
  result: AutoPipelineSourcesSchema,
});
export const draftAutoPipelineCommand = defineCommand({
  domain: pipelinesDomain,
  name: "draft_auto_pipeline",
  critical: [],
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ environmentId: Schema.String, tabId: Schema.String }),
  result: AutoPipelineDraftSchema,
});
export const cancelAutoPipelineDraftCommand = defineCommand({
  domain: pipelinesDomain,
  name: "cancel_auto_pipeline_draft",
  critical: [],
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ environmentId: Schema.String, tabId: Schema.String }),
  result: Schema.Void,
});
export const confirmAutoPipelineCommand = defineCommand({
  domain: pipelinesDomain,
  name: "confirm_auto_pipeline",
  critical: [],
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ draftId: Schema.String, ticket: AutoPipelineTicketSchema }),
  result: GetBuildPipelineResultSchema,
});

/** Where an environment tab's draft stands; the `auto-pipeline` tab reads it on mount. */
export const getAutoPipelineStateCommand = defineCommand({
  domain: pipelinesDomain,
  name: "get_auto_pipeline_state",
  critical: [],
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ environmentId: Schema.String, tabId: Schema.String }),
  result: AutoPipelineStateSchema,
});
/** Keeps the user's in-progress ticket edits with the draft, so leaving the tab keeps them. */
export const saveAutoPipelineEditsCommand = defineCommand({
  domain: pipelinesDomain,
  name: "save_auto_pipeline_edits",
  critical: [],
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ draftId: Schema.String, edits: AutoPipelineEditsSchema }),
  result: Schema.Void,
});

const checked = Schema.optionalKey(Schema.Unknown);

/**
 * `StartBuildPipelineInput` (build-pipeline.ts), every key the start guard and
 * `BuildPipelineService.start` read. `launch_build_pipeline` takes the same
 * request with `agentType` optional.
 */
const startFields = {
  taskId: checked,
  projectId: checked,
  environmentType: checked,
  delegationBaseBranch: checked,
  delegationBaseCommit: checked,
  agentType: checked,
  steps: checked,
  reviewers: checked,
  reviewPreparation: checked,
  taskTitle: checked,
  taskSnapshot: checked,
  source: checked,
  environmentOptions: checked,
  namingPrompt: checked,
  existingEnvironmentId: checked,
  maxIterations: checked,
  featurePlanId: checked,
  deliveryPolicy: checked,
} as const;

const pipelineArgs = Schema.Struct({ pipelineId: Schema.String });
const reviewerArgs = Schema.Struct({ pipelineId: Schema.String, reviewerId: Schema.String });
const stageArgs = Schema.Struct({ pipelineId: Schema.String, stageId: Schema.String });
const messageArgs = Schema.Struct({ pipelineId: Schema.String, messageId: Schema.String });
const textArgs = Schema.Struct({ pipelineId: Schema.String, text: Schema.String });

// --------------------------------------------------------------- launches

export const startBuildPipelineCommand = defineCommand({
  domain: pipelinesDomain,
  name: "start_build_pipeline",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct(startFields),
  result: BuildPipelineSchema,
  critical: ["existingEnvironmentId", "deliveryPolicy"],
});

export const createFeatureBuildCommand = defineCommand({
  domain: pipelinesDomain,
  name: "create_feature_build",
  since: 1,
  access: "workspace",
  read: false,
  // `CreateFeatureBuildInput` (feature-build.ts), checked by its guard.
  args: Schema.Struct({
    projectId: checked,
    title: checked,
    description: checked,
    acceptanceCriteria: checked,
    environmentType: checked,
    environmentOptions: checked,
    agentType: checked,
    steps: checked,
    reviewers: checked,
    reviewPreparation: checked,
    images: checked,
    deliveryPolicy: checked,
    requestId: checked,
  }),
  result: CreateFeatureBuildResultSchema,
  critical: ["requestId", "deliveryPolicy"],
});

/**
 * The debug button: a ticket written from the user's Problem / objective and
 * Expected result, with the source environment's details, transcript and an
 * optional screenshot, and the one pipeline environment that builds it
 * (`features/debug-build.ts`).
 */
export const createDebugBuildCommand = defineCommand({
  domain: pipelinesDomain,
  name: "create_debug_build",
  since: 1,
  access: "workspace",
  read: false,
  // `CreateDebugBuildInput` (debug-build.ts), checked by its guard.
  args: Schema.Struct({
    environmentId: checked,
    problem: checked,
    expectedResult: checked,
    screenshot: checked,
    requestId: checked,
  }),
  result: CreateDebugBuildResultSchema,
  critical: ["requestId"],
});

const ticketChoices = {
  environmentType: Schema.String,
  agentType: checked,
  steps: checked,
  reviewers: checked,
  reviewPreparation: checked,
  environmentOptions: checked,
  deliveryPolicy: checked,
  includeComments: Schema.Boolean,
};
/**
 * One revision-bound ticket launch as its owner runs it: the source, the
 * revision it was shown at and only the choices the launcher made. The owner
 * resolves the content and saved defaults itself.
 */
const ticketLaunch = {
  ...ticketChoices,
  projectId: Schema.String,
  taskId: Schema.String,
  requestId: Schema.String,
  revision: Schema.String,
  installationId: Schema.optionalKey(Schema.String),
  namespace: Schema.optionalKey(Schema.String),
  source: Schema.Unknown,
  existingEnvironmentId: checked,
  featurePlanId: checked,
};
const TicketLaunchSchema = Schema.Struct(ticketLaunch);
export type TicketLaunch = typeof TicketLaunchSchema.Type;
const ticketOperation = Schema.Struct({
  installationId: Schema.String,
  namespace: Schema.String,
  operation: Schema.NullOr(
    Schema.Struct({
      ...OperationStatusSchema.fields,
      ticketId: Schema.optionalKey(Schema.String),
      ticketRevision: Schema.optionalKey(Schema.String),
      pipelineId: Schema.optionalKey(Schema.String),
      environmentId: Schema.optionalKey(Schema.String),
      setup: Schema.Literals(["none", "starting", "approval", "failed", "admitted", "unavailable"]),
      actions: Schema.Array(Schema.Literals(["refresh", "review", "open", "approve"])),
    }),
  ),
});
export type TicketOperationSnapshot = typeof ticketOperation.Type;

export const getTicketOperationCommand = defineCommand({
  domain: pipelinesDomain,
  name: "get_ticket_operation",
  since: 3,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    projectId: Schema.String,
    taskId: Schema.optionalKey(Schema.String),
    requestId: Schema.optionalKey(Schema.String),
  }),
  result: ticketOperation,
  critical: [],
});
export const createCompleteTicketCommand = defineCommand({
  domain: pipelinesDomain,
  name: "create_complete_ticket",
  since: 3,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    requestId: Schema.String,
    namespace: Schema.String,
    installationId: Schema.String,
    title: Schema.String,
    description: Schema.String,
    acceptanceCriteria: Schema.String,
    priority: Schema.optionalKey(Schema.Literals(TICKET_PRIORITIES)),
    images: Schema.Array(Schema.Struct({ filename: Schema.String, data: Schema.String })),
    build: Schema.NullOr(Schema.Struct(ticketChoices)),
  }),
  result: ticketOperation,
  critical: [
    "requestId",
    "namespace",
    "installationId",
    "images",
    "acceptanceCriteria",
    "priority",
    "build",
  ],
});
/**
 * The Build button. On a command node a Kanban or Linear launch is admitted
 * there first (one build per ticket attempt across the fleet), then run by
 * `nodeId`'s owner, or by the command node itself when it is null or absent.
 */
export const launchTicketBuildCommand = defineCommand({
  domain: pipelinesDomain,
  name: "launch_ticket_build",
  since: 3,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    ...ticketLaunch,
    nodeId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    /**
     * The test coverage mode of the project the ticket was opened in, sent
     * when another machine runs the build. Not critical: a node that predates
     * it drops it and reviews in strict mode.
     */
    reviewTestCoverage: Schema.optionalKey(Schema.Literals(REVIEW_TEST_COVERAGE_MODES)),
    /** That project's test order, sent alike; a node that predates it validates before review. */
    pipelineTestOrder: Schema.optionalKey(Schema.Literals(PIPELINE_TEST_ORDERS)),
  }),
  result: BuildPipelineSchema,
  critical: [
    "requestId",
    "installationId",
    "namespace",
    "revision",
    "source",
    "includeComments",
    "existingEnvironmentId",
    "deliveryPolicy",
    "nodeId",
  ],
});
const destination = {
  controllerId: Schema.String,
  ownerId: Schema.String,
  operationId: Schema.String,
  projectId: Schema.String,
};
/** A command node's admitted launch, run by its owner as `launch_ticket_build` would. */
export const executeTicketBuildCommand = defineCommand({
  domain: pipelinesDomain,
  name: "execute_ticket_build",
  since: 3,
  access: "internal",
  read: false,
  args: Schema.Struct({
    ...destination,
    source: Schema.String,
    launch: TicketLaunchSchema,
    reviewTestCoverage: Schema.optionalKey(Schema.Literals(REVIEW_TEST_COVERAGE_MODES)),
    pipelineTestOrder: Schema.optionalKey(Schema.Literals(PIPELINE_TEST_ORDERS)),
  }),
  result: Schema.NullOr(BuildPipelineSchema),
  critical: ["controllerId", "ownerId", "operationId", "source", "launch"],
});
export const findTicketBuildCommand = defineCommand({
  domain: pipelinesDomain,
  name: "get_ticket_build_outcome",
  since: 3,
  access: "internal",
  read: true,
  args: Schema.Struct({ ...destination, pipelineId: Schema.NullOr(Schema.String) }),
  result: Schema.NullOr(BuildPipelineSchema),
  critical: [],
});
/**
 * Fences a failed copy of a ticket attempt on its owner, so a newer admission
 * cannot be joined by a restart of the old one; `release` lifts a fence whose
 * admission never ran. `fenced: false` means the copy is no longer failed.
 */
export const fenceTicketBuildCommand = defineCommand({
  domain: pipelinesDomain,
  name: "fence_ticket_build",
  since: 3,
  access: "internal",
  read: false,
  args: Schema.Struct({
    ...destination,
    pipelineId: Schema.String,
    release: Schema.Boolean,
  }),
  result: Schema.Struct({ fenced: Schema.Boolean }),
  critical: ["controllerId", "ownerId", "operationId", "pipelineId", "release"],
});
/**
 * A leaf's board launches waiting for its one command node to admit them
 * (`apps/backend/src/core/ticket-launch-relay.ts`): the command node collects
 * them when the leaf announces one (`node-ticket-launch-requested`) and on
 * every reconnect. Collecting marks each one taken; a taken one is returned
 * again until it is answered, so a command node that restarted admits it
 * again under the same request key.
 */
export const collectTicketLaunchRequestsCommand = defineCommand({
  domain: pipelinesDomain,
  name: "collect_ticket_launch_requests",
  since: 3,
  access: "internal",
  read: false,
  args: Schema.Struct({ controllerId: Schema.String }),
  result: Schema.Struct({ launches: Schema.Array(TicketLaunchSchema) }),
  critical: ["controllerId"],
});
/**
 * The command node's admission of a leaf's relayed launch: the pipeline it
 * started on the leaf, or why it refused. `notStarted` says nothing ran.
 */
export const answerTicketLaunchRequestCommand = defineCommand({
  domain: pipelinesDomain,
  name: "answer_ticket_launch_request",
  since: 3,
  access: "internal",
  read: false,
  args: Schema.Struct({
    controllerId: Schema.String,
    requestId: Schema.String,
    pipelineId: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
    notStarted: Schema.Boolean,
  }),
  result: Schema.Struct({ answered: Schema.Boolean }),
  critical: ["controllerId", "requestId", "pipelineId", "error", "notStarted"],
});

export const launchBuildPipelineCommand = defineCommand({
  domain: pipelinesDomain,
  name: "launch_build_pipeline",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct(startFields),
  result: BuildPipelineSchema,
  critical: ["existingEnvironmentId", "deliveryPolicy"],
});

export const startFeaturePlanBuildCommand = defineCommand({
  domain: pipelinesDomain,
  name: "start_feature_plan_build",
  since: 1,
  access: "workspace",
  read: false,
  // `StartFeaturePlanBuildInput` (feature-build.ts), checked by its guard.
  args: Schema.Struct({ featureId: checked, environmentType: checked, agentType: checked }),
  result: StartFeaturePlanBuildResultSchema,
  critical: [],
});

// --------------------------------------------------------------- controls

function pipelineControl<const Name extends string>(name: Name) {
  return defineCommand({
    domain: pipelinesDomain,
    name,
    since: 1,
    access: "workspace",
    read: false,
    args: pipelineArgs,
    result: BuildPipelineSchema,
    critical: [],
  });
}

function reviewerControl<const Name extends string>(name: Name) {
  return defineCommand({
    domain: pipelinesDomain,
    name,
    since: 1,
    access: "workspace",
    read: false,
    args: reviewerArgs,
    result: BuildPipelineSchema,
    critical: [],
  });
}

export const pauseBuildPipelineCommand = pipelineControl("pause_build_pipeline");
export const resumeBuildPipelineCommand = pipelineControl("resume_build_pipeline");
export const cancelBuildPipelineCommand = pipelineControl("cancel_build_pipeline");

export const sendBuildPipelineMessageCommand = defineCommand({
  domain: pipelinesDomain,
  name: "send_build_pipeline_message",
  since: 1,
  access: "workspace",
  read: false,
  args: textArgs,
  result: BuildPipelineSchema,
  critical: [],
});

export const steerBuildPipelineCommand = defineCommand({
  domain: pipelinesDomain,
  name: "steer_build_pipeline",
  since: 1,
  access: "workspace",
  read: false,
  args: textArgs,
  result: SteerBuildPipelineResultSchema,
  critical: [],
});

export const steerQueuedBuildPipelineMessageCommand = defineCommand({
  domain: pipelinesDomain,
  name: "steer_queued_build_pipeline_message",
  since: 1,
  access: "workspace",
  read: false,
  args: messageArgs,
  result: SteerQueuedBuildPipelineMessageResultSchema,
  critical: [],
});

export const removeQueuedBuildPipelineMessageCommand = defineCommand({
  domain: pipelinesDomain,
  name: "remove_queued_build_pipeline_message",
  since: 1,
  access: "workspace",
  read: false,
  args: messageArgs,
  result: RemoveQueuedBuildPipelineMessageResultSchema,
  critical: [],
});

export const retryBuildPipelineReviewCommand = pipelineControl("retry_build_pipeline_review");
export const retryBuildPipelineStageCommand = pipelineControl("retry_build_pipeline_stage");
export const retryBuildPipelineReviewerCommand = reviewerControl("retry_build_pipeline_reviewer");
export const restartBuildPipelineReviewerCommand = reviewerControl(
  "restart_build_pipeline_reviewer",
);
export const stopBuildPipelineReviewerCommand = reviewerControl("stop_build_pipeline_reviewer");

export const restartBuildPipelineStepCommand = defineCommand({
  domain: pipelinesDomain,
  name: "restart_build_pipeline_step",
  since: 1,
  access: "workspace",
  read: false,
  // `selection` is "Restart in…" (`isBuildPipelineRestartSelection`).
  args: Schema.Struct({ pipelineId: Schema.String, stageId: Schema.String, selection: checked }),
  result: BuildPipelineSchema,
  critical: ["selection"],
});

export const previewBuildPipelineCodeRewindCommand = defineCommand({
  domain: pipelinesDomain,
  name: "preview_build_pipeline_code_rewind",
  since: 1,
  access: "workspace",
  read: true,
  args: stageArgs,
  result: CodeRewindPreviewSchema,
  critical: [],
});

export const rewindBuildPipelineCodeCommand = defineCommand({
  domain: pipelinesDomain,
  name: "rewind_build_pipeline_code",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    pipelineId: Schema.String,
    stageId: Schema.String,
    expectedHead: Schema.String,
  }),
  result: BuildPipelineSchema,
  critical: [],
});

export const skipBuildPipelineStepCommand = defineCommand({
  domain: pipelinesDomain,
  name: "skip_build_pipeline_step",
  since: 1,
  access: "workspace",
  read: false,
  args: stageArgs,
  result: BuildPipelineSchema,
  critical: [],
});

/**
 * The user lets a stopped build go on without one named check's pass. Refused
 * to every coordinator credential (`COORDINATOR_DENIED_COMMANDS`). `resultKey`
 * (`changeTestResultKey`) names the result the user saw.
 */
export const acceptBuildPipelineTestCommand = defineCommand({
  domain: pipelinesDomain,
  name: "accept_build_pipeline_test",
  since: 3,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    pipelineId: Schema.String,
    itemId: Schema.String,
    reason: Schema.String,
    resultKey: Schema.String,
  }),
  result: BuildPipelineSchema,
  critical: [],
});

export const restartBuildPipelineCurrentStepCommand = pipelineControl(
  "restart_build_pipeline_current_step",
);
export const retryBuildPipelineInteractionFailureCommand = pipelineControl(
  "retry_build_pipeline_interaction_failure",
);
export const retryBuildPipelineCompletionCommentCommand = pipelineControl(
  "retry_build_pipeline_completion_comment",
);

// --------------------------------------------------------------- reads and records

export const getBuildPipelineCommand = defineCommand({
  domain: pipelinesDomain,
  name: "get_build_pipeline",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    pipelineId: Schema.String,
    knownRevision: checked,
    knownSessions: checked,
    prioritySessionKey: checked,
    /**
     * The detail fingerprint the caller holds (`""` for none). Its presence
     * asks for the conditional shape with `detailFingerprint`, and the record
     * without its detail when the fingerprint still matches. An older backend
     * ignores it and returns the whole record.
     */
    knownDetailFingerprint: checked,
    /**
     * The control fingerprint the caller holds (`""` for none), sent with
     * `knownDetailFingerprint` and without `knownSessions`. When it and the
     * detail fingerprint still match, the answer carries only the live fields
     * (`controlOmitted`, `@orkestrator/protocol/build-pipeline-live`). An older
     * backend ignores it (network-bytes 2001).
     */
    knownControlFingerprint: checked,
  }),
  result: GetBuildPipelineResultSchema,
  critical: [],
});

export const getBuildPipelineSessionProjectionCommand = defineCommand({
  domain: pipelinesDomain,
  name: "get_build_pipeline_session_projection",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    pipelineId: Schema.String,
    sessionKey: Schema.String,
    refreshUsage: Schema.optionalKey(Schema.Boolean),
    /** Status only: answer with no transcript messages (network-bytes 1012). */
    omitMessages: Schema.optionalKey(Schema.Boolean),
  }),
  result: NullableProjectionSchema,
  critical: [],
});

export const getBuildPipelineWorkerTranscriptCommand = defineCommand({
  domain: pipelinesDomain,
  name: "get_build_pipeline_worker_transcript",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ environmentId: Schema.String, tabId: Schema.String, limit: checked }),
  // `null` only for a Multi Review reviewer address the supervisor no longer knows.
  result: Schema.NullOr(PipelineWorkerTranscriptSchema),
  critical: [],
});

export const listBuildPipelinesCommand = defineCommand({
  domain: pipelinesDomain,
  name: "list_build_pipelines",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    projectId: Schema.String,
    knownRevisions: checked,
    knownManifestGeneration: checked,
    knownResourceRevision: checked,
    /**
     * Rows without their detail (`detailOmitted`, `detailFingerprint`): what a
     * list shows. A build tab reads the detail through `get_build_pipeline`.
     * An older backend ignores it and answers whole records.
     */
    omitDetail: Schema.optionalKey(Schema.Boolean),
  }),
  result: ListBuildPipelinesResultSchema,
  critical: [],
});

/** Refused on every call: pipeline state is backend-owned. Kept for older renderers' error text. */
export const saveBuildPipelineCommand = defineCommand({
  domain: pipelinesDomain,
  name: "save_build_pipeline",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({}),
  result: Schema.Void,
  critical: [],
});

export const deleteBuildPipelineCommand = defineCommand({
  domain: pipelinesDomain,
  name: "delete_build_pipeline",
  since: 1,
  access: "workspace",
  read: false,
  args: pipelineArgs,
  result: Schema.Void,
  critical: [],
});

export const clearTaskBuildStatusCommand = defineCommand({
  domain: pipelinesDomain,
  name: "clear_task_build_status",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ taskId: Schema.String }),
  result: Schema.Struct({
    task: KanbanTaskSchema,
    removedPipelineIds: mutableArray(Schema.String),
  }),
  critical: [],
});

export const setEnvironmentUnreadCommand = defineCommand({
  domain: pipelinesDomain,
  name: "set_environment_unread",
  since: 1,
  access: "workspace",
  read: false,
  // `unread` is read leniently (anything but `true` clears the badge);
  // `expectedLastActivityAt` may be `null`. `sessionKeys` acknowledges only
  // those sessions' results. A clear with an empty list or just an activity
  // token acknowledges environment-wide work. Omit both for explicit dismissal.
  args: Schema.Struct({
    environmentId: Schema.String,
    unread: checked,
    expectedLastActivityAt: checked,
    sessionKeys: Schema.optionalKey(mutableArray(Schema.String)),
  }),
  result: ClientEnvironmentSchema,
  critical: ["expectedLastActivityAt"],
});

// --------------------------------------------------------------- workflow results

export const getWorkflowResultMetricsCommand = defineCommand({
  domain: pipelinesDomain,
  name: "get_workflow_result_metrics",
  since: 1,
  access: "admin",
  read: true,
  args: Schema.Struct({}),
  result: WorkflowResultMetricsResultSchema,
  critical: [],
});

export const getWorkflowResultToolsRolloutCommand = defineCommand({
  domain: pipelinesDomain,
  name: "get_workflow_result_tools_rollout",
  since: 1,
  access: "admin",
  read: true,
  args: Schema.Struct({}),
  result: WorkflowResultToolsSettingsSchema,
  critical: [],
});

/**
 * Finished builds and Multi Reviews of the last ninety days, deleted
 * environments included (docs/architecture/work-history.md).
 */
export const listRecentWorkCommand = defineCommand({
  domain: pipelinesDomain,
  name: "list_recent_work",
  since: 3,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    projectId: Schema.String,
    kind: Schema.optionalKey(Schema.Literals(WORK_KINDS)),
    limit: Schema.optionalKey(Schema.Int),
    before: Schema.optionalKey(Schema.String),
  }),
  result: ListRecentWorkResultSchema,
  critical: [],
});

/**
 * What a ticket's tests gave, for builds and Multi Reviews whose own record is
 * gone, with the end of each command's output (docs/architecture/work-history.md).
 */
export const listKeptTestResultsCommand = defineCommand({
  domain: pipelinesDomain,
  name: "list_kept_test_results",
  since: 3,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    projectId: Schema.String,
    ticketId: Schema.String,
    before: Schema.optionalKey(Schema.String),
  }),
  result: ListKeptTestResultsSchema,
  critical: [],
});

export const PIPELINES_COMMANDS = [
  listRecentWorkCommand,
  listKeptTestResultsCommand,
  autoPipelineSourcesCommand,
  draftAutoPipelineCommand,
  cancelAutoPipelineDraftCommand,
  confirmAutoPipelineCommand,
  getAutoPipelineStateCommand,
  saveAutoPipelineEditsCommand,
  startBuildPipelineCommand,
  createFeatureBuildCommand,
  createDebugBuildCommand,
  executeTicketBuildCommand,
  findTicketBuildCommand,
  fenceTicketBuildCommand,
  collectTicketLaunchRequestsCommand,
  answerTicketLaunchRequestCommand,
  launchBuildPipelineCommand,
  launchTicketBuildCommand,
  createCompleteTicketCommand,
  getTicketOperationCommand,
  startFeaturePlanBuildCommand,
  pauseBuildPipelineCommand,
  resumeBuildPipelineCommand,
  cancelBuildPipelineCommand,
  sendBuildPipelineMessageCommand,
  steerBuildPipelineCommand,
  steerQueuedBuildPipelineMessageCommand,
  removeQueuedBuildPipelineMessageCommand,
  retryBuildPipelineReviewCommand,
  retryBuildPipelineStageCommand,
  retryBuildPipelineReviewerCommand,
  restartBuildPipelineReviewerCommand,
  stopBuildPipelineReviewerCommand,
  restartBuildPipelineStepCommand,
  previewBuildPipelineCodeRewindCommand,
  rewindBuildPipelineCodeCommand,
  skipBuildPipelineStepCommand,
  acceptBuildPipelineTestCommand,
  restartBuildPipelineCurrentStepCommand,
  retryBuildPipelineInteractionFailureCommand,
  retryBuildPipelineCompletionCommentCommand,
  getBuildPipelineCommand,
  getBuildPipelineSessionProjectionCommand,
  getBuildPipelineWorkerTranscriptCommand,
  listBuildPipelinesCommand,
  saveBuildPipelineCommand,
  deleteBuildPipelineCommand,
  clearTaskBuildStatusCommand,
  setEnvironmentUnreadCommand,
  getWorkflowResultMetricsCommand,
  getWorkflowResultToolsRolloutCommand,
] as const;
