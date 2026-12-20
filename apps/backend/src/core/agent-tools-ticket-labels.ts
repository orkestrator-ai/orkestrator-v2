import type { McpServer } from "@modelcontextprotocol/server";
import { Schema } from "effect";
import { type KanbanTask, type StorageService, parseKanbanLabelInput } from "./storage/index.js";
import { describe, str, toolInput, withDefault } from "./tool-schema.js";
import {
  ticketLabelColorField,
  ticketLabelDescriptionField,
  ticketLabelNameField,
} from "./ticket-tool-fields.js";

/**
 * The worker agent tools for ticket labels, scoped to the credential's
 * project: `list_ticket_labels` with the read group, `create_ticket_label`
 * and `set_ticket_label` with the write group. `create_ticket` and
 * `update_ticket` take `labels` too; these add or remove one at a time and
 * manage the project's catalogue.
 */
export function registerAgentTicketLabelTools(
  server: McpServer,
  storage: StorageService,
  scope: { projectId: string },
  access: { read: boolean; write: boolean },
  ticketResult: (ticket: KanbanTask) => {
    content: Array<{ type: "text"; text: string }>;
    structuredContent: Record<string, unknown>;
  },
): void {
  const toolResult = (value: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
  });
  if (access.read) {
    server.registerTool(
      "list_ticket_labels",
      {
        title: "List Kanban ticket labels",
        description: "List project and in-use labels with ticketCount.",
        inputSchema: toolInput(Schema.Struct({})),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async () => {
        const labels = await storage.kanban.getKanbanLabels(scope.projectId);
        return toolResult({ labels, total: labels.length });
      },
    );
  }
  if (!access.write) return;
  server.registerTool(
    "create_ticket_label",
    {
      title: "Create a Kanban ticket label",
      description: "Create a project label or update its color or description.",
      inputSchema: toolInput(
        Schema.Struct({
          name: ticketLabelNameField,
          color: ticketLabelColorField,
          description: ticketLabelDescriptionField,
        }),
      ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name, color, description }) => {
      const { label, created } = await storage.kanban.createKanbanLabel(
        scope.projectId,
        parseKanbanLabelInput({
          name,
          ...(color !== undefined ? { color } : {}),
          ...(description !== undefined ? { description } : {}),
        }),
      );
      return toolResult({ label, created });
    },
  );

  server.registerTool(
    "set_ticket_label",
    {
      title: "Add or remove a ticket label",
      description: "Add or remove one ticket label. Reuse existing spelling.",
      inputSchema: toolInput(
        Schema.Struct({
          ticketId: str({ trim: true, min: 1, max: 200 }),
          name: ticketLabelNameField,
          present: describe(withDefault(Schema.Boolean, true), "False removes the label."),
        }),
      ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ ticketId, name, present }) => {
      const owned = (await storage.kanban.getKanbanTasks(scope.projectId)).some(
        (candidate) => candidate.id === ticketId,
      );
      if (!owned) throw new Error(`Kanban ticket not found in this project: ${ticketId}`);
      const ticket = await storage.kanban.setKanbanTaskLabel(
        ticketId,
        name,
        present,
        scope.projectId,
      );
      return ticketResult(ticket);
    },
  );
}
