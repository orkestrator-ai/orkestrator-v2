/**
 * Project notes between a command node and its leaf
 * (docs/architecture/backend-operations.md, "Project notes"). Leaf side,
 * called by an attached command node over its link only (never routable
 * through a portal, workspace grant or relay; see `node-routing.ts`):
 *
 * - `get_project_notes_sync`: the leaf's current text, its revision and
 *   digest. The text is left out when it is the one `knownDigest` names.
 * - `apply_project_notes_sync`: the command node's text, over the revision
 *   just read. The leaf keeps what it replaces as an earlier version, marked
 *   for the user's choice with `setAside`.
 *
 * An older leaf answers `unknown-command`, is sent nothing and keeps its own
 * notes.
 *
 * Browser-safe.
 */
import * as Schema from "effect/Schema";
import { defineCommand } from "../../command.js";
import { ticketSyncDomain } from "./domain.js";

const optionalUnknown = Schema.optionalKey(Schema.Unknown);
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const getProjectNotesSyncCommand = defineCommand({
  domain: ticketSyncDomain,
  name: "get_project_notes_sync",
  since: 1,
  access: "internal",
  read: true,
  args: Schema.Struct({
    controllerId: optionalUnknown,
    projectId: optionalUnknown,
    knownDigest: Schema.optionalKey(Schema.String),
  }),
  result: Schema.Struct({
    /** Zero when this machine has no notes for the project. */
    revision,
    digest: Schema.String,
    content: Schema.optionalKey(Schema.String),
    savedAt: Schema.String,
    savedBy: Schema.optionalKey(Schema.String),
  }),
  critical: [],
});

export const applyProjectNotesSyncCommand = defineCommand({
  domain: ticketSyncDomain,
  name: "apply_project_notes_sync",
  since: 1,
  access: "internal",
  read: false,
  args: Schema.Struct({
    controllerId: optionalUnknown,
    projectId: optionalUnknown,
    content: Schema.String,
    savedAt: optionalUnknown,
    savedBy: optionalUnknown,
    machine: optionalUnknown,
    expectedRevision: revision,
    setAside: Schema.optionalKey(Schema.Boolean),
  }),
  /** `applied: false`: the notes changed there since they were read. */
  result: Schema.Struct({ applied: Schema.Boolean }),
  critical: ["expectedRevision", "setAside"],
});

export const NOTES_SYNC_COMMANDS = [
  getProjectNotesSyncCommand,
  applyProjectNotesSyncCommand,
] as const;
