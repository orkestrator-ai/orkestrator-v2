import type { McpServer } from "@modelcontextprotocol/server";
import {
  GET_PROJECT_NOTES_TOOL,
  projectNotesPage,
  SAVE_PROJECT_NOTES_TOOL,
} from "@orkestrator/protocol/project-notes";
import { Schema } from "effect";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { registerGetProjectNotesTool, type ReadableNotes } from "../project-notes-tool.js";
import { describe, int, toolInput } from "../tool-schema.js";
import { toolResult } from "./tool-support.js";
import type { CoordinatorControlScope } from "./tools.js";

/**
 * The project's notes as tools (docs/architecture/backend-operations.md,
 * "Project notes"). Every conversation of the project reads them; only the
 * main one, which alone holds `tickets`, is offered the save, and
 * `save_coordinator_project_notes` checks that again with the turn's origin.
 */
export const PROJECT_NOTES_TOOL_CAPABILITIES: ReadonlyArray<readonly [string, string]> = [
  [GET_PROJECT_NOTES_TOOL, "discovery"],
  [SAVE_PROJECT_NOTES_TOOL, "tickets"],
];

export function registerProjectNotesTools(
  server: McpServer,
  invoke: ControlMcpInvoker,
  scope: CoordinatorControlScope,
): void {
  registerGetProjectNotesTool(server, () =>
    invoke<ReadableNotes>("get_project_notes", { projectId: scope.projectId }),
  );
  server.registerTool(
    SAVE_PROJECT_NOTES_TOOL,
    {
      title: "Save project notes",
      description:
        "Replace the project notes, only when the user asks in this turn. Read them whole first, send the whole text, keep what the user did not ask to change, then say what you changed. The earlier version is kept.",
      inputSchema: toolInput(
        Schema.Struct({
          content: Schema.String,
          expectedRevision: describe(int({ min: 0 }), "The revision you read."),
        }),
      ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ content, expectedRevision }) => {
      const { conflict, note } = await invoke<{ conflict: boolean; note: ReadableNotes }>(
        "save_coordinator_project_notes",
        { scope, content, expectedRevision },
      );
      if (!conflict) {
        return toolResult({ saved: true, revision: note.revision, length: content.length });
      }
      const current = note.content ?? "";
      return {
        ...toolResult({
          saved: false,
          error:
            "The notes changed since you read them, so nothing was saved. Make the change to the current text and save with its revision.",
          revision: note.revision ?? 0,
          length: current.length,
          ...projectNotesPage(current, 0),
        }),
        isError: true,
      };
    },
  );
}
