import { McpServer } from "@modelcontextprotocol/server";
import { Schema } from "effect";
import type { NodeStatus } from "@orkestrator/protocol/command-nodes";
import { HOME_PROJECT_TOOL_NAMES } from "@orkestrator/protocol/coordinator";
import type { NodeSummariesResult } from "@orkestrator/protocol/node-summaries";
import type { PortalLayout } from "@orkestrator/protocol/portal-layout";
import { homeDirectory } from "../coordinator/index.js";
import type { CoordinatorControlScope } from "./tools.js";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { int, str, toolInput, withDefault } from "../tool-schema.js";

export const HOME_TOOLS: ReadonlySet<string> = new Set(HOME_PROJECT_TOOL_NAMES);

/** Resolve a logical main, never a selected tab or a cached conversation id.
 * Consumers must call this again at contact time. No RPC to the target. */
export async function visibleProjects(invoke: ControlMcpInvoker, filter: readonly string[]) {
  const status = await invoke<NodeStatus>("get_node_status");
  if (status.mode === "leaf") throw new Error("Project discovery requires the command node.");
  const [layout, summaries, local, profile] = await Promise.all([
    invoke<PortalLayout>("get_portal_layout"),
    invoke<NodeSummariesResult>("get_node_summaries"),
    // The command sidebar has the full project list. The portal's cached
    // self summary can be truncated and survives a failed refresh.
    invoke<Record<string, unknown>[]>("get_projects"),
    invoke<{ displayName: string }>("get_backend_profile"),
  ]);
  return homeDirectory(layout, summaries, local, profile, filter);
}

function result(value: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

export function homeProjectTools(
  invoke: ControlMcpInvoker,
  granted: boolean,
  filter: readonly string[] = [],
  delegation?: CoordinatorControlScope,
) {
  const server = new McpServer({ name: "orkestrator-home", version: "1.0.0" });
  if (!granted) return server;
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  server.registerTool(
    "list_visible_projects",
    {
      description:
        "List visible environment-list projects and their default main coordinators. Follow nextOffset until null. Use the exact key to resolve a project. Ask for clarification when labels coincide.",
      annotations,
      inputSchema: toolInput(Schema.Struct({ offset: withDefault(int({ min: 0 }), 0) })),
    },
    async ({ offset }) => {
      const projects = await visibleProjects(invoke, filter);
      const page = projects.slice(offset, offset + 50);
      return result({
        projects: page,
        nextOffset: offset + page.length < projects.length ? offset + page.length : null,
      });
    },
  );
  server.registerTool(
    "resolve_project_coordinator",
    {
      description:
        "Check a key from list_visible_projects against the current environment list. Returns the project's main coordinator or unavailable. Does not contact or start a coordinator.",
      annotations,
      inputSchema: toolInput(Schema.Struct({ key: str({ min: 1, max: 4096 }) })),
    },
    async ({ key }) => {
      const project = (await visibleProjects(invoke, filter)).find((item) => item.key === key);
      return result(
        project
          ? { status: "available", ...project }
          : { status: "unavailable", message: "Project unavailable." },
      );
    },
  );
  if (delegation) {
    server.registerTool(
      "delegate_project_work",
      {
        description:
          "Send a user-requested implementation task by Agent Mail to the current main coordinator for one visible project, starting it if needed. Use the exact key from resolve_project_coordinator. Call once per project with its own instructions and a fresh requestId. Keep that ID for retries. Report unconfirmed delivery without resending under a new ID.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: toolInput(
          Schema.Struct({
            key: str({ min: 1, max: 4096 }),
            requestId: str({ min: 1, max: 128 }),
            instructions: str({ min: 1, max: 32768 }),
          }),
        ),
      },
      async ({ key, requestId, instructions }) => {
        try {
          return result(
            await invoke<Record<string, unknown>>("delegate_home_project_work", {
              coordinatorId: delegation.coordinatorId,
              conversationId: delegation.conversationId,
              mailboxIncarnationId: delegation.mailboxIncarnationId,
              key,
              requestId,
              instructions,
            }),
          );
        } catch {
          return result({
            key,
            requestId,
            status: "unconfirmed",
            message:
              "Could not confirm the handoff. Check project availability and reuse the same request ID if retrying.",
          });
        }
      },
    );
  }
  return server;
}
