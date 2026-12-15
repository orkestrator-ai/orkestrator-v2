/**
 * `kanban` commands for Linear boards (docs/architecture/tickets.md, "Linear"):
 * which Linear board a project uses, the picker's teams, the ids a write can
 * use, and creating, updating and deleting issues on that board.
 *
 * Every write names a `projectId` and is refused unless the issue is on that
 * project's linked board, so neither the Linear tab nor a coordinator can
 * change a team the key can merely see. New commands of domain version 2: an
 * older node answers `unknown-command`.
 *
 * Browser-safe.
 */
import { OperationStatusSchema } from "../../operation-status.js";
import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { mutableArray } from "../../model-schema.js";
import { kanbanDomain } from "./domain.js";
import {
  LinearBoardLinkResultSchema,
  LinearBoardLinkSchema,
  LinearBoardOptionsSchema,
  LinearConnectionStatusSchema,
  LinearIssueDetailSchema,
  LinearIssueFilesSchema,
  LinearNodeConnectionSchema,
  LinearTeamSchema,
} from "./schemas.js";

const optionalString = Schema.optionalKey(Schema.String);
const optionalIds = Schema.optionalKey(mutableArray(Schema.String));
/** Linear's priority: 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
const optionalPriority = Schema.optionalKey(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
);

/** Every team the key can see, with its projects: the board picker's choices. */
export const getLinearTeamsCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_linear_teams",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({}),
  result: mutableArray(LinearTeamSchema),
  critical: [],
});

/** The board a project is linked to on this machine. */
export const getLinearBoardLinkCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_linear_board_link",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({ projectId: Schema.String }),
  result: LinearBoardLinkResultSchema,
  critical: [],
});

/**
 * Links a project to a team (optionally one Linear project in it). The link
 * is keyed by the project's repository, so it reaches the same repository's
 * project on every machine. Refused when another project here has that board.
 */
export const setLinearBoardLinkCommand = defineCommand({
  domain: kanbanDomain,
  name: "set_linear_board_link",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    teamId: Schema.String,
    linearProjectId: optionalString,
  }),
  result: LinearBoardLinkSchema,
  critical: [],
});

/** Removes a project's link here and, through sync, on every machine with the repository. */
export const clearLinearBoardLinkCommand = defineCommand({
  domain: kanbanDomain,
  name: "clear_linear_board_link",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({ projectId: Schema.String }),
  result: Schema.Struct({ cleared: Schema.Boolean }),
  critical: [],
});

/** The project board's workflow states, labels and members. */
export const getLinearBoardOptionsCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_linear_board_options",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({ projectId: Schema.String }),
  result: LinearBoardOptionsSchema,
  critical: [],
});

/**
 * The Linear-hosted files an issue on the project's board refers to, each with
 * a link that opens without Linear sign-in for a few minutes. `url` is the
 * link as the issue's text has it, without a signature.
 */
export const getLinearIssueFilesCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_linear_issue_files",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({
    projectId: Schema.String,
    issueId: Schema.String,
    fileUrl: Schema.optionalKey(Schema.String),
    offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  result: LinearIssueFilesSchema,
  critical: ["offset"],
});

/**
 * Creates an issue on the project's board. `requestKey` makes a retry answer
 * with the issue the first call created instead of making a second one.
 */
export const createLinearIssueCommand = defineCommand({
  domain: kanbanDomain,
  name: "create_linear_issue",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    requestKey: Schema.String,
    title: Schema.String,
    description: optionalString,
    priority: optionalPriority,
    stateId: optionalString,
    assigneeId: optionalString,
    labelIds: optionalIds,
    estimate: Schema.optionalKey(Schema.Finite),
  }),
  result: LinearIssueDetailSchema,
  critical: ["requestKey"],
});

/** A board drop names the cards and anchor. Only the owner calculates write positions. */
const moveSnapshot = Schema.Struct({
  ...OperationStatusSchema.fields,
  installationId: Schema.String,
  requestId: Schema.String,
  actions: mutableArray(Schema.Literals(["refresh", "retry", "review"])),
  issues: mutableArray(
    Schema.Struct({
      issueId: Schema.String,
      outcome: Schema.Literals(["pending", "writing", "moved", "failed", "unknown", "changed"]),
      sortOrder: Schema.optionalKey(Schema.Finite),
      updatedAt: optionalString,
    }),
  ),
});
export type MoveSnapshot = typeof moveSnapshot.Type;
const moveIntent = Schema.Struct({
  projectId: Schema.String,
  requestId: Schema.String,
  stateId: Schema.String,
  issueIds: mutableArray(Schema.String),
  anchor: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ issueId: Schema.String, before: Schema.Boolean })),
  ),
});
export type MoveIntent = typeof moveIntent.Type;
export const startLinearMoveCommand = defineCommand({
  domain: kanbanDomain,
  name: "start_linear_move",
  since: 2,
  access: "workspace",
  read: false,
  args: moveIntent,
  result: moveSnapshot,
  critical: ["requestId", "anchor", "issueIds", "stateId"],
});
export const retryLinearMoveCommand = defineCommand({
  domain: kanbanDomain,
  name: "retry_linear_move",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    operationId: Schema.String,
    revision: Schema.Finite,
  }),
  result: moveSnapshot,
  critical: ["operationId", "revision"],
});
export const getLinearMoveCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_linear_move",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({ projectId: Schema.String, requestId: optionalString }),
  result: Schema.NullOr(moveSnapshot),
  critical: [],
});
export const updateLinearIssueCommand = defineCommand({
  domain: kanbanDomain,
  name: "update_linear_issue",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    issueId: Schema.String,
    title: optionalString,
    description: optionalString,
    priority: optionalPriority,
    stateId: optionalString,
    assigneeId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    addedLabelIds: optionalIds,
    removedLabelIds: optionalIds,
    estimate: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
    sortOrder: Schema.optionalKey(Schema.Finite),
  }),
  result: LinearIssueDetailSchema,
  critical: [],
});

/**
 * Moves an issue on the project's board to Linear's trash, where Linear keeps
 * it restorable for 30 days (it is never deleted permanently from here).
 * Refused unless the issue is on that board. An older node answers
 * `unknown-command`.
 */
export const deleteLinearIssueCommand = defineCommand({
  domain: kanbanDomain,
  name: "delete_linear_issue",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    issueId: Schema.String,
  }),
  result: Schema.Struct({ deleted: Schema.Boolean }),
  critical: [],
});

/**
 * On a command node: each other machine's Linear connection as it was last
 * read (signed in as whom, and the key's fingerprint). Never a key.
 */
export const getLinearNodeConnectionsCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_linear_node_connections",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({}),
  result: mutableArray(LinearNodeConnectionSchema),
  critical: [],
});

/**
 * On a command node, at the user's request: copies the Linear key of a
 * connected machine this window cannot reach to this machine, once, over the
 * node link, and verifies it here (docs/architecture/command-nodes.md,
 * "Settings"). The key is never returned.
 */
export const copyLinearConnectionFromNodeCommand = defineCommand({
  domain: kanbanDomain,
  name: "copy_linear_connection_from_node",
  since: 2,
  access: "admin",
  read: false,
  args: Schema.Struct({ nodeId: Schema.String }),
  result: LinearConnectionStatusSchema,
  critical: [],
});

export const LINEAR_BOARD_COMMANDS = [
  getLinearTeamsCommand,
  getLinearBoardLinkCommand,
  setLinearBoardLinkCommand,
  clearLinearBoardLinkCommand,
  getLinearBoardOptionsCommand,
  getLinearIssueFilesCommand,
  createLinearIssueCommand,
  startLinearMoveCommand,
  retryLinearMoveCommand,
  getLinearMoveCommand,
  updateLinearIssueCommand,
  deleteLinearIssueCommand,
  getLinearNodeConnectionsCommand,
  copyLinearConnectionFromNodeCommand,
] as const;
