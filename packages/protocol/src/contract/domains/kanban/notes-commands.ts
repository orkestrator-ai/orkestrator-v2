/**
 * The earlier versions of a project's notes and what a user does with them,
 * and the project coordinator's own save
 * (docs/architecture/backend-operations.md, "Project notes"). The text itself
 * is read and saved by the notes commands in `commands.ts`.
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";
import type { ProjectNotesHistory, ProjectNotesVersion } from "../../../project-notes.js";
import { defineCommand } from "../../command.js";
import { modelRecord, mutableArray } from "../../model-schema.js";
import { kanbanDomain } from "./domain.js";
import { ProjectNotesSchema } from "./schemas.js";

const summaryFields = {
  savedAt: Schema.String,
  savedBy: Schema.Literals(["user", "coordinator"]),
  machineName: Schema.String,
  length: Schema.Finite,
};

const VersionSummarySchema = modelRecord<ProjectNotesHistory["versions"][number]>()({
  id: Schema.String,
  ...summaryFields,
  revision: Schema.optional(Schema.Finite),
  conflict: Schema.optional(Schema.Literal(true)),
});

const CommitResultSchema = Schema.Struct({ conflict: Schema.Boolean, note: ProjectNotesSchema });

/** The earlier versions, newest first, without their text. */
export const listProjectNotesVersionsCommand = defineCommand({
  domain: kanbanDomain,
  name: "list_project_notes_versions",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({ projectId: Schema.String }),
  result: modelRecord<ProjectNotesHistory>()({
    projectId: Schema.String,
    current: modelRecord<ProjectNotesHistory["current"]>()({
      ...summaryFields,
      revision: Schema.Finite,
    }),
    versions: mutableArray(VersionSummarySchema),
  }),
  critical: [],
});

export const getProjectNotesVersionCommand = defineCommand({
  domain: kanbanDomain,
  name: "get_project_notes_version",
  since: 2,
  access: "workspace",
  read: true,
  args: Schema.Struct({ projectId: Schema.String, versionId: Schema.String }),
  result: modelRecord<ProjectNotesVersion>()({
    id: Schema.String,
    content: Schema.String,
    savedAt: Schema.String,
  }),
  critical: [],
});

/** Makes an earlier version current again. The text it replaces becomes a version. */
export const restoreProjectNotesVersionCommand = defineCommand({
  domain: kanbanDomain,
  name: "restore_project_notes_version",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({
    projectId: Schema.String,
    versionId: Schema.String,
    expectedRevision: Schema.Finite,
  }),
  result: CommitResultSchema,
  critical: ["expectedRevision"],
});

/** The user keeps the current text over one that was set aside; that one stays a version. */
export const dismissProjectNotesConflictCommand = defineCommand({
  domain: kanbanDomain,
  name: "dismiss_project_notes_conflict",
  since: 2,
  access: "workspace",
  read: false,
  args: Schema.Struct({ projectId: Schema.String, versionId: Schema.String }),
  result: Schema.Void,
  critical: [],
});

/**
 * The project coordinator's save (`save_project_notes` in its tools): its
 * main conversation only, inside a turn the user started.
 */
export const saveCoordinatorProjectNotesCommand = defineCommand({
  domain: kanbanDomain,
  name: "save_coordinator_project_notes",
  since: 2,
  access: "internal",
  read: false,
  args: Schema.Struct({
    scope: Schema.optionalKey(Schema.Unknown),
    content: Schema.String,
    expectedRevision: Schema.Finite,
  }),
  result: CommitResultSchema,
  critical: ["expectedRevision"],
});

export const PROJECT_NOTES_VERSION_COMMANDS = [
  listProjectNotesVersionsCommand,
  getProjectNotesVersionCommand,
  restoreProjectNotesVersionCommand,
  dismissProjectNotesConflictCommand,
  saveCoordinatorProjectNotesCommand,
] as const;
