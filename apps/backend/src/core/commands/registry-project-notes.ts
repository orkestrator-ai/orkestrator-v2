import { coordinatorMainConversation } from "@orkestrator/protocol/coordinator";
import {
  dismissProjectNotesConflictCommand,
  getProjectNotesVersionCommand,
  listProjectNotesVersionsCommand,
  restoreProjectNotesVersionCommand,
  saveCoordinatorProjectNotesCommand,
} from "@orkestrator/protocol/contract/domains/kanban";
import {
  applyProjectNotesSyncCommand,
  getProjectNotesSyncCommand,
} from "@orkestrator/protocol/contract/domains/ticket-sync";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { createLogger } from "@orkestrator/protocol/logger";
import {
  isProjectNotesAuthor,
  PROJECT_NOTES_LIMITS,
  type ProjectNotesMachine,
} from "@orkestrator/protocol/project-notes";
import { projectNotesDigest } from "../storage/index.js";
import type { CommandContext } from "./context.js";
import type { CommandRegistrar } from "./registry-types.js";
import { userTurnActive } from "./registry-home-delegation.js";
import { attachedController } from "./registry-ticket-sync.js";
import { asNonBlankString } from "./validation.js";

const log = createLogger("storage");

/**
 * Project notes beyond the plain read and save (`registry-kanban.ts`): their
 * earlier versions, the project coordinator's save, and the leaf side of
 * sync between machines, called by an attached command node over its link
 * only (docs/architecture/backend-operations.md, "Project notes").
 *
 * Nothing here logs a note's text: sizes and revisions only.
 */

async function thisMachine(context: CommandContext): Promise<string> {
  const profile = await context.nodes?.selfProfile().catch(() => null);
  return profile?.displayName || "This machine";
}

/** The machine a text came from, as another node named it. */
function machineOf(value: unknown): ProjectNotesMachine | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { nodeId, name } = value as Record<string, unknown>;
  if (typeof nodeId !== "string" || typeof name !== "string" || !nodeId || !name) return undefined;
  return { nodeId: nodeId.slice(0, 200), name: name.slice(0, 200) };
}

/**
 * The notes this coordinator may save: its own project's, from the main
 * conversation, while a turn the user started is running. Mail, a timer and
 * another agent never start one, and a side agent only reads.
 */
async function savableProject(scope: unknown, context: CommandContext): Promise<string> {
  const { projectId, coordinatorId, conversationId, turnOrigin } = (scope ?? {}) as Record<
    string,
    unknown
  >;
  if (typeof coordinatorId !== "string" || typeof projectId !== "string") {
    throw new Error("Coordinator scope is required");
  }
  const workspace = await context.storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
  const main = workspace && coordinatorMainConversation(workspace);
  if (
    workspace?.projectId !== projectId ||
    projectId === ORKESTRATOR_WORKSPACE_ID ||
    workspace.lifecycleState !== "ready" ||
    !main ||
    main.id !== conversationId ||
    main.startupError
  ) {
    throw new Error("Only this project's main coordinator may save its notes.");
  }
  if (
    (turnOrigin !== undefined && turnOrigin !== null) ||
    main.statusTurn ||
    !userTurnActive(context, workspace, main)
  ) {
    throw new Error(
      "The notes were not changed. They can be saved only in a turn the user started; ask the user to request the change.",
    );
  }
  return projectId;
}

export function registerProjectNotesCommands(register: CommandRegistrar): void {
  register(listProjectNotesVersionsCommand, async ({ projectId }, context) => {
    const { note, versions } = context.storage.kanban.projectNotes.history(
      asNonBlankString(projectId, "projectId"),
    );
    const here = await thisMachine(context);
    return {
      projectId,
      current: {
        revision: note.revision ?? 0,
        savedAt: note.updatedAt,
        savedBy: note.savedBy ?? "user",
        machineName: note.machine?.name ?? here,
        length: note.content.length,
      },
      versions: versions.map(({ content, machine, savedBy, conflict, ...version }) => ({
        ...version,
        // Nothing to choose once the current notes say the same.
        ...(conflict && content !== note.content ? { conflict } : {}),
        savedBy: savedBy ?? "user",
        machineName: machine?.name ?? here,
        length: content.length,
      })),
    };
  });

  register(getProjectNotesVersionCommand, ({ projectId, versionId }, { storage }) => {
    const version = storage.kanban.projectNotes
      .history(asNonBlankString(projectId, "projectId"))
      .versions.find((candidate) => candidate.id === versionId);
    if (!version) throw new Error("This version of the notes is no longer kept");
    return version;
  });

  register(
    restoreProjectNotesVersionCommand,
    ({ projectId, versionId, expectedRevision }, { storage }) =>
      storage.kanban.projectNotes.restore(
        asNonBlankString(projectId, "projectId"),
        asNonBlankString(versionId, "versionId"),
        expectedRevision,
      ),
  );

  register(dismissProjectNotesConflictCommand, ({ projectId, versionId }, { storage }) =>
    storage.kanban.projectNotes.dismissConflict(
      asNonBlankString(projectId, "projectId"),
      asNonBlankString(versionId, "versionId"),
    ),
  );

  register(
    saveCoordinatorProjectNotesCommand,
    async ({ scope, content, expectedRevision }, context) => {
      if (content.length > PROJECT_NOTES_LIMITS.maxCoordinatorChars) {
        throw new Error(
          `Notes saved here can have at most ${PROJECT_NOTES_LIMITS.maxCoordinatorChars} characters.`,
        );
      }
      const projectId = await savableProject(scope, context);
      const result = context.storage.kanban.commitNotes(
        projectId,
        content,
        expectedRevision,
        "coordinator",
      );
      log.info("project-notes.coordinator-save", {
        projectId,
        saved: !result.conflict,
        revision: result.note.revision,
        chars: content.length,
      });
      return result;
    },
  );

  const leafProject = async (args: { readonly projectId?: unknown }, context: CommandContext) => {
    const projectId = asNonBlankString(args.projectId, "projectId");
    if (!(await context.storage.getProject(projectId))) {
      throw new Error("That project does not exist on this node.");
    }
    return projectId;
  };

  register(getProjectNotesSyncCommand, async (args, context) => {
    attachedController(args, context);
    const note = context.storage.kanban.projectNotes.get(await leafProject(args, context));
    const digest = projectNotesDigest(note.content);
    return {
      revision: note.revision ?? 0,
      digest,
      ...(digest === args.knownDigest ? {} : { content: note.content }),
      savedAt: note.updatedAt,
      ...(note.savedBy ? { savedBy: note.savedBy } : {}),
    };
  });

  register(applyProjectNotesSyncCommand, async (args, context) => {
    attachedController(args, context);
    if (args.content.length > PROJECT_NOTES_LIMITS.maxSyncChars) {
      throw new Error("The notes are too long to send between machines.");
    }
    const { conflict } = context.storage.kanban.projectNotes.applyShared(
      await leafProject(args, context),
      {
        content: args.content,
        ...(typeof args.savedAt === "string" && Number.isFinite(Date.parse(args.savedAt))
          ? { savedAt: args.savedAt }
          : {}),
        ...(isProjectNotesAuthor(args.savedBy) ? { savedBy: args.savedBy } : {}),
        machine: machineOf(args.machine),
      },
      { expectedRevision: args.expectedRevision, conflict: args.setAside === true },
    );
    return { applied: !conflict };
  });
}
