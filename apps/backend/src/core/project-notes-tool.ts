import type { McpServer } from "@modelcontextprotocol/server";
import { GET_PROJECT_NOTES_TOOL, projectNotesPage } from "@orkestrator/protocol/project-notes";
import { Schema } from "effect";
import { int, toolInput } from "./tool-schema.js";

/** The stored fields the tool answers from. */
export interface ReadableNotes {
  content?: string;
  revision?: number;
  updatedAt?: string;
}

/**
 * `get_project_notes`: the user's notes of the agent's own project, read when
 * it is called. One tool for a project's coordinator (`control-mcp/`) and the
 * agents in its environments (`agent-tools.ts`); the server binds the project.
 */
export function registerGetProjectNotesTool(
  server: Pick<McpServer, "registerTool">,
  read: () => Promise<ReadableNotes>,
): void {
  server.registerTool(
    GET_PROJECT_NOTES_TOOL,
    {
      title: "Read project notes",
      description:
        "The user's current project notes and their revision. Long notes come in parts: pass nextOffset as offset.",
      inputSchema: toolInput(Schema.Struct({ offset: Schema.optionalKey(int({ min: 0 })) })),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ offset }) => {
      const notes = await read();
      const content = notes.content ?? "";
      const value = {
        revision: notes.revision ?? 0,
        ...(notes.revision ? { savedAt: notes.updatedAt } : {}),
        length: content.length,
        ...projectNotesPage(content, offset ?? 0),
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
        structuredContent: value,
      };
    },
  );
}
