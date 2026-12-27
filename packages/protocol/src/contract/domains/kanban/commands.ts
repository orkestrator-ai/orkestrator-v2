/**
 * `kanban` commands (plan item 7008): a project's Kanban tickets with their
 * comments, images and acceptance-criterion checks, project notes, feature
 * plans and the backend-owned planning exchange, and the machine's Linear
 * connection.
 *
 * Argument schemas declare every key the handler reads and decode tolerantly
 * (§11.4). A key the handler required with `asString`/`asNonBlankString` is
 * `Schema.String` (same "Expected taskId to be a string" text; the blank check
 * stays in the handler); a key it reads leniently (`typeof … === "string"`) or
 * checks with its own message (`requestId`, `sections`, `checks`, `updates`,
 * `role`, `kind`, the conditional-read pair) stays `optionalKey(Unknown)`, so
 * nothing an older client sends is refused and every message is unchanged.
 *
 * Kanban ticket ids are the same on every node (a leaf's copy of a command
 * node's ticket keeps its id), so these results are node-scoped: a client
 * keeps them under the node it asked.
 *
 * Browser-safe.
 */
import { TICKET_PRIORITIES } from "../../../ticket-priority.js";
import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { kanbanDomain } from "./domain.js";
import { LINEAR_BOARD_COMMANDS } from "./linear-commands.js";
import { PROJECT_NOTES_VERSION_COMMANDS } from "./notes-commands.js";
import {
  FeaturePlanListSchema,
  FeaturePlanningRecordSchema,
  FeaturePlanSchema,
  KanbanLabelCreateResultSchema,
  KanbanMergeClosureResultSchema,
  KanbanTaskListSchema,
  KanbanTaskSchema,
  LinearCompletionCommentResultSchema,
  LinearConnectionStatusSchema,
  LinearIssueCommentSchema,
  LinearIssueDetailSchema,
  LinearIssueListItemSchema,
  ProjectNotesSchema,
  snapshotRead,
  TicketLabelSummaryListSchema,
} from "./schemas.js";

const optionalUnknown = Schema.optionalKey(Schema.Unknown);

/** The conditional-read pair (`conditionalManifestSnapshot`), checked by the handler together. */
const conditionalReadFields = {
  knownManifestGeneration: optionalUnknown,
  knownResourceRevision: optionalUnknown,
};

/** Ticket content (`asTicketContentInput`): checked with their own messages. */
const ticketContentFields = {
  priority: Schema.optionalKey(Schema.Literals(TICKET_PRIORITIES)),
  kind: optionalUnknown,
  markdown: optionalUnknown,
  sections: optionalUnknown,
};

// --- Tickets ------------------------------------------------------------------

/** A project's tickets on this node, or the conditional answer. */
export const getKanbanTasksCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_kanban_tasks",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    projectId: Schema.String,
    ...conditionalReadFields,
    /**
     * Rows without the ticket's body (`kanbanTaskListRow`,
     * `@orkestrator/protocol/kanban-list-row`), marked `bodyOmitted`; the body
     * is read per ticket with `get_kanban_task`. An older backend ignores it
     * (network-bytes 2002).
     */
    omitBodies: Schema.optionalKey(Schema.Boolean),
  }),
  result: snapshotRead(KanbanTaskListSchema),
  critical: [],
});

/**
 * One ticket of a project on this node, in the shape `get_kanban_tasks` rows
 * have, or `null` when it no longer exists there (deleted, or a ticket of
 * another project with the same id). The renderer reads it when a `kanban`
 * change names the ticket (`recordId`), instead of the whole board (PL-3).
 */
export const getKanbanTaskCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_kanban_task",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({ projectId: Schema.String, taskId: Schema.String }),
  result: Schema.NullOr(KanbanTaskSchema),
  critical: [],
});

/**
 * Creates a ticket. `description` may be left out when `markdown` or
 * `sections` carry the content. `requestId` makes a retry return the first
 * ticket.
 */
export const addKanbanTaskCommand = defineCommand({
  domain: kanbanDomain,
  name: "add_kanban_task",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    requestId: optionalUnknown,
    ...ticketContentFields,
    acceptanceCriteria: optionalUnknown,
    status: optionalUnknown,
    projectId: Schema.String,
    title: Schema.String,
    description: optionalUnknown,
    labels: optionalUnknown,
  }),
  result: KanbanTaskSchema,
  critical: ["requestId", "markdown", "sections", "labels", "priority"],
});

/** Updates a ticket's fields and content; a field left out is unchanged. */
export const updateKanbanTaskCommand = defineCommand({
  domain: kanbanDomain,
  name: "update_kanban_task",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    taskId: Schema.String,
    ...ticketContentFields,
    title: optionalUnknown,
    description: optionalUnknown,
    acceptanceCriteria: optionalUnknown,
    status: optionalUnknown,
    environmentId: optionalUnknown,
    buildPipelineId: optionalUnknown,
    prUrl: optionalUnknown,
    prState: optionalUnknown,
    prMergeCommented: optionalUnknown,
    labels: optionalUnknown,
    preserveDoneStatus: optionalUnknown,
  }),
  result: KanbanTaskSchema,
  critical: ["markdown", "sections", "labels", "priority", "preserveDoneStatus"],
});

/** Writes Verify results onto the ticket's criteria; `null` when the ticket is gone. */
export const recordKanbanCriteriaChecksCommand = defineCommand({
  domain: kanbanDomain,
  name: "record_kanban_criteria_checks",
  since: 1,
  access: "workspace",
  read: false,
  // `checks` items stay strict in the handler: a value, not argument keys.
  args: Schema.Struct({ taskId: Schema.String, checks: optionalUnknown }),
  result: Schema.NullOr(KanbanTaskSchema),
  critical: [],
});

/**
 * Moves a ticket whose pull request merged to done, once per pull request
 * (`kanban-merge-closure.ts`). The build pipeline's terminal lifecycle calls
 * it in process.
 */
export const closeKanbanTaskForMergedPrCommand = defineCommand({
  domain: kanbanDomain,
  name: "close_kanban_task_for_merged_pr",
  since: 1,
  access: "internal",
  read: false,
  args: Schema.Struct({ taskId: Schema.String, prUrl: Schema.String }),
  result: KanbanMergeClosureResultSchema,
  critical: [],
});

/** The labels a project offers: its catalogue plus every name a ticket carries. */
export const getKanbanLabelsCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_kanban_labels",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ projectId: Schema.String }),
  result: TicketLabelSummaryListSchema,
  critical: [],
});

/**
 * Adds a label to a project's catalogue; an existing name (any case) is kept
 * and takes the colour or description given. The values are checked by the
 * handler (`parseKanbanLabelInput`) with its own messages.
 */
export const createKanbanLabelCommand = defineCommand({
  domain: kanbanDomain,
  name: "create_kanban_label",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    name: optionalUnknown,
    color: optionalUnknown,
    description: optionalUnknown,
  }),
  result: KanbanLabelCreateResultSchema,
  critical: [],
});

/**
 * Adds one label to a ticket, or removes it with `present: false`.
 * `projectId` refuses a ticket of another project with the same id.
 */
export const setKanbanTaskLabelCommand = defineCommand({
  domain: kanbanDomain,
  name: "set_kanban_task_label",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    taskId: Schema.String,
    name: Schema.String,
    present: optionalUnknown,
    projectId: optionalUnknown,
  }),
  result: KanbanTaskSchema,
  critical: ["projectId"],
});

export const deleteKanbanTaskCommand = defineCommand({
  domain: kanbanDomain,
  name: "delete_kanban_task",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ taskId: Schema.String }),
  result: Schema.Void,
  critical: [],
});

/** Coordinator deletion: project and idle-work checks happen under storage leases. */
export const deleteIdleKanbanTaskCommand = defineCommand({
  domain: kanbanDomain,
  name: "delete_idle_kanban_task",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ taskId: Schema.String, projectId: Schema.String }),
  result: Schema.Void,
  critical: ["projectId"],
});

/**
 * Adds a comment. `projectId` refuses a ticket of another project with the
 * same id; `requestId` makes a retry add nothing new.
 */
export const addKanbanCommentCommand = defineCommand({
  domain: kanbanDomain,
  name: "add_kanban_comment",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    requestId: optionalUnknown,
    taskId: Schema.String,
    text: Schema.String,
    projectId: optionalUnknown,
  }),
  result: KanbanTaskSchema,
  critical: ["requestId", "projectId"],
});

export const deleteKanbanCommentCommand = defineCommand({
  domain: kanbanDomain,
  name: "delete_kanban_comment",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ taskId: Schema.String, commentId: Schema.String }),
  result: KanbanTaskSchema,
  critical: [],
});

/** Stores an image (base64 `data`, converted to WebP) on a ticket. */
export const addKanbanImageCommand = defineCommand({
  domain: kanbanDomain,
  name: "add_kanban_image",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ taskId: Schema.String, filename: Schema.String, data: Schema.String }),
  result: KanbanTaskSchema,
  critical: [],
});

export const deleteKanbanImageCommand = defineCommand({
  domain: kanbanDomain,
  name: "delete_kanban_image",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ taskId: Schema.String, imageId: Schema.String }),
  result: KanbanTaskSchema,
  critical: [],
});

/** A ticket image's bytes, base64-encoded WebP. */
export const getKanbanImageDataCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_kanban_image_data",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ imageId: Schema.String }),
  result: Schema.String,
  critical: [],
});

// --- Project notes --------------------------------------------------------------

export const getProjectNotesCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_project_notes",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ projectId: Schema.String, ...conditionalReadFields }),
  result: snapshotRead(ProjectNotesSchema),
  critical: [],
});

export const commitProjectNotesCommand = defineCommand({
  domain: kanbanDomain,
  name: "commit_project_notes",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    content: Schema.String,
    expectedRevision: Schema.Finite,
  }),
  result: Schema.Struct({ conflict: Schema.Boolean, note: ProjectNotesSchema }),
  critical: ["expectedRevision"],
});

export const saveProjectNotesCommand = defineCommand({
  domain: kanbanDomain,
  name: "save_project_notes",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ projectId: Schema.String, content: Schema.String }),
  result: ProjectNotesSchema,
  critical: [],
});

// --- Feature plans --------------------------------------------------------------

export const getFeaturePlansCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_feature_plans",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({ projectId: Schema.String, ...conditionalReadFields }),
  result: snapshotRead(FeaturePlanListSchema),
  critical: [],
});

export const createFeaturePlanCommand = defineCommand({
  domain: kanbanDomain,
  name: "create_feature_plan",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ projectId: Schema.String }),
  result: FeaturePlanSchema,
  critical: [],
});

/** `updates` stays strict in the handler (`asFeaturePlanUpdates`): a value, not argument keys. */
export const updateFeaturePlanCommand = defineCommand({
  domain: kanbanDomain,
  name: "update_feature_plan",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ featureId: Schema.String, updates: optionalUnknown }),
  result: FeaturePlanSchema,
  critical: [],
});

const planMessageFields = {
  role: optionalUnknown,
  content: Schema.String,
  stateApplication: optionalUnknown,
  modelId: optionalUnknown,
};

export const appendFeaturePlanMessageCommand = defineCommand({
  domain: kanbanDomain,
  name: "append_feature_plan_message",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ featureId: Schema.String, ...planMessageFields }),
  result: FeaturePlanSchema,
  critical: [],
});

export const appendFeatureStoryMessageCommand = defineCommand({
  domain: kanbanDomain,
  name: "append_feature_story_message",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ featureId: Schema.String, storyId: Schema.String, ...planMessageFields }),
  result: FeaturePlanSchema,
  critical: [],
});

// --- Backend-owned planning -------------------------------------------------------

export const listFeatureAgentsCommand = defineCommand({
  domain: kanbanDomain,
  critical: [],
  name: "list_feature_agents",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({}),
  /**
   * Each eligible agent with its coordinator tier and, below `enforced`, the
   * caveat the picker shows beside it.
   */
  result: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      tier: Schema.String,
      reason: Schema.optional(Schema.String),
    }),
  ),
});
export const convertFeatureStoriesCommand = defineCommand({
  domain: kanbanDomain,
  critical: [],
  name: "convert_feature_stories",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({ featureId: Schema.String }),
  result: FeaturePlanSchema,
});
/** Hands the user message to the planning supervisor and returns the attached record. */
export const startFeaturePlanningCommand = defineCommand({
  domain: kanbanDomain,
  name: "start_feature_planning",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    agent: optionalUnknown,
    operationId: optionalUnknown,
    featureId: Schema.String,
    kind: optionalUnknown,
    storyId: optionalUnknown,
    userMessage: Schema.String,
  }),
  result: FeaturePlanningRecordSchema,
  critical: ["operationId"],
});

export const retryFeaturePlanningCommand = defineCommand({
  domain: kanbanDomain,
  name: "retry_feature_planning",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ featureId: Schema.String }),
  result: FeaturePlanningRecordSchema,
  critical: [],
});

export const cancelFeaturePlanningCommand = defineCommand({
  domain: kanbanDomain,
  name: "cancel_feature_planning",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ featureId: Schema.String }),
  result: Schema.Void,
  critical: [],
});

// --- Linear ---------------------------------------------------------------------

/** The stored Linear key's state, verified against Linear. Never returns the key. */
export const getLinearConnectionCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_linear_connection",
  since: 1,
  access: "workspace",
  read: true,
  args: Schema.Struct({}),
  result: LinearConnectionStatusSchema,
  critical: [],
});

export const connectLinearCommand = defineCommand({
  domain: kanbanDomain,
  name: "connect_linear",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({ apiKey: Schema.String }),
  result: LinearConnectionStatusSchema,
  critical: [],
});

export const disconnectLinearCommand = defineCommand({
  domain: kanbanDomain,
  name: "disconnect_linear",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({}),
  result: LinearConnectionStatusSchema,
  critical: [],
});

export const getLinearIssuesCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_linear_issues",
  since: 1,
  access: "workspace",
  read: true,
  // With projectId, only the issues on that project's linked board.
  args: Schema.Struct({ projectId: Schema.optionalKey(Schema.String) }),
  result: Schema.mutable(Schema.Array(LinearIssueListItemSchema)),
  critical: [],
});

export const getLinearIssueCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_linear_issue",
  since: 1,
  access: "workspace",
  read: true,
  // With projectId, refused unless the issue is on that project's linked board.
  args: Schema.Struct({ issueId: Schema.String, projectId: Schema.optionalKey(Schema.String) }),
  result: LinearIssueDetailSchema,
  critical: [],
});

export const postLinearIssueCommentCommand = defineCommand({
  domain: kanbanDomain,
  name: "post_linear_issue_comment",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    issueId: Schema.String,
    body: Schema.String,
    // With projectId, refused unless the issue is on that project's linked board.
    projectId: Schema.optionalKey(Schema.String),
  }),
  result: LinearIssueCommentSchema,
  critical: [],
});

/**
 * Posts a pipeline's completion comment once per ending (`pipelineId` and
 * `outcome`, `complete` or `failed`, are the guard).
 */
export const postLinearCompletionCommentCommand = defineCommand({
  domain: kanbanDomain,
  name: "post_linear_completion_comment",
  since: 1,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    pipelineId: Schema.String,
    issueId: Schema.String,
    body: Schema.String,
    outcome: Schema.optionalKey(Schema.String),
  }),
  result: LinearCompletionCommentResultSchema,
  critical: [],
});

/** Every `kanban` command. */
export const KANBAN_COMMANDS = [
  getKanbanTasksCommand,
  getKanbanTaskCommand,
  addKanbanTaskCommand,
  updateKanbanTaskCommand,
  recordKanbanCriteriaChecksCommand,
  closeKanbanTaskForMergedPrCommand,
  getKanbanLabelsCommand,
  createKanbanLabelCommand,
  setKanbanTaskLabelCommand,
  deleteKanbanTaskCommand,
  deleteIdleKanbanTaskCommand,
  addKanbanCommentCommand,
  deleteKanbanCommentCommand,
  addKanbanImageCommand,
  deleteKanbanImageCommand,
  getKanbanImageDataCommand,
  getProjectNotesCommand,
  commitProjectNotesCommand,
  saveProjectNotesCommand,
  ...PROJECT_NOTES_VERSION_COMMANDS,
  getFeaturePlansCommand,
  createFeaturePlanCommand,
  updateFeaturePlanCommand,
  appendFeaturePlanMessageCommand,
  appendFeatureStoryMessageCommand,
  listFeatureAgentsCommand,
  convertFeatureStoriesCommand,
  startFeaturePlanningCommand,
  retryFeaturePlanningCommand,
  cancelFeaturePlanningCommand,
  getLinearConnectionCommand,
  connectLinearCommand,
  disconnectLinearCommand,
  getLinearIssuesCommand,
  getLinearIssueCommand,
  postLinearIssueCommentCommand,
  postLinearCompletionCommentCommand,
  ...LINEAR_BOARD_COMMANDS,
] as const;
