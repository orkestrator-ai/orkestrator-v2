import { McpServer } from "@modelcontextprotocol/server";
import { Schema } from "effect";
import type { NodeStatus } from "@orkestrator/protocol/command-nodes";
import { HOME_PROJECT_TOOL_NAMES } from "@orkestrator/protocol/coordinator";
import {
  toNodeProjectSummary,
  type NodeSummariesResult,
} from "@orkestrator/protocol/node-summaries";
import {
  buildRepositoryTree,
  orderMachines,
  repositoryLabel,
  repositoryOpenTarget,
  repositoryProjectList,
  shownMachineIds,
  type PortalLayout,
} from "@orkestrator/protocol/portal-layout";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { createProjectStatusReader } from "./home-status.js";
import { int, list, str, toolInput, withDefault } from "../tool-schema.js";

export const HOME_TOOLS: ReadonlySet<string> = new Set(HOME_PROJECT_TOOL_NAMES);

/** Resolve a logical main, never a selected tab or a cached conversation id.
 * Consumers must call this again at contact time. No RPC to the target. */
async function visibleProjects(
  invoke: ControlMcpInvoker,
  filter: readonly string[],
  includeActivity = false,
) {
  const status = await invoke<NodeStatus>("get_node_status");
  if (status.mode === "leaf") throw new Error("Project discovery requires the command node.");
  const plain = () =>
    invoke<Record<string, unknown>[]>("get_projects").then((rows) => ({
      rows,
      activityKnown: false,
    }));
  const [layout, { selfId, nodes }, { rows: local, activityKnown }, profile] = await Promise.all([
    invoke<PortalLayout>("get_portal_layout"),
    invoke<NodeSummariesResult>("get_node_summaries"),
    // The command sidebar has the full project list. The portal's cached
    // self summary can be truncated and survives a failed refresh.
    // Coordinator activity is optional: losing it must not lose the projects.
    includeActivity
      ? invoke<Record<string, unknown>[]>("get_projects", {
          includeCoordinatorPromptTime: true,
          summaryIcons: true,
        }).then((rows) => ({ rows, activityKnown: true }), plain)
      : plain(),
    invoke<{ displayName: string }>("get_backend_profile"),
  ]);
  const machines = orderMachines(
    [
      {
        backendId: selfId,
        connectionId: selfId,
        name: profile.displayName,
        projects: local.flatMap((row, index) => toNodeProjectSummary(selfId, row, index) ?? []),
        loaded: true,
      },
      ...nodes.map((node) => ({
        backendId: node.nodeId,
        connectionId: node.nodeId,
        name: node.view.displayName,
        projects: node.projects,
        // Only a summary from the node's latest read. One kept after a failed
        // refresh ("stale") or awaiting its reconnect read ("catching-up")
        // can still list a project the node, and a window's live scope of
        // it, already removed. Such a copy answers unavailable (no contact)
        // rather than being resolved; "degraded" missed only environments.
        loaded:
          node.available &&
          node.loadedAt !== null &&
          (node.freshness === "current" || node.freshness === "degraded"),
      })),
    ],
    layout,
    selfId,
  );
  const shown = shownMachineIds(machines, filter);
  for (const machine of machines) if (!machine.loaded) shown.delete(machine.connectionId);
  const list = repositoryProjectList(machines, shown, layout, selfId);
  return buildRepositoryTree(list.shown).map((entry) => {
    const members = entry.kind === "folder" ? entry.projects : [entry.project];
    const target = repositoryOpenTarget(members, selfId)!;
    return {
      copies: members.map(({ machine, project }) => ({
        machine: machine.name,
        local: machine.backendId === selfId,
        activityKnown: machine.backendId === selfId && activityKnown,
        project,
      })),
      project: {
        key: entry.kind === "folder" ? entry.name : entry.project.id,
        label: entry.kind === "folder" ? repositoryLabel(entry.name) : entry.project.name,
        coordinator: {
          nodeId: target.machine.backendId,
          machine: target.machine.name,
          projectId: target.project.ref.projectId,
          role: "main" as const,
        },
      },
    };
  });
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
  /** The home-folder server to add these tools to, when the scope also has it. */
  server: McpServer = new McpServer({ name: "orkestrator-home", version: "1.0.0" }),
) {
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
        projects: page.map((entry) => entry.project),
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
      const project = (await visibleProjects(invoke, filter)).find(
        (item) => item.project.key === key,
      )?.project;
      return result(
        project
          ? { status: "available", ...project }
          : { status: "unavailable", message: "Project unavailable." },
      );
    },
  );
  server.registerTool(
    "get_project_status",
    {
      description:
        "Read current activity, pipelines, monitored pull requests and tickets for 1–4 exact keys from list_visible_projects. Each project includes up to three of its copyCount visible copies. Follow nextCopyOffset for that key alone using copyOffset; a key with no copies at that offset returns none. Lists prioritize active and recent items and include totals. Null sections are unavailable; a null coordinatorActivity is unknown, not idle. Starts no work.",
      annotations: { ...annotations, openWorldHint: true },
      inputSchema: toolInput(
        Schema.Struct({
          keys: list(str({ min: 1, max: 4096 }), { min: 1, max: 4 }),
          copyOffset: withDefault(int({ min: 0 }), 0),
        }),
      ),
    },
    async ({ keys, copyOffset }) => {
      const unique = Array.from(new Set(keys));
      const directory = await visibleProjects(invoke, filter, true).catch(() => null);
      // Not knowing which projects are visible is not the same as a project
      // being gone: say which one it is.
      if (!directory) {
        return result({
          projects: unique.map((key) => ({ key, status: "unavailable" })),
          error: "Project directory unavailable.",
        });
      }
      const read = createProjectStatusReader(invoke);
      const projects = await Promise.all(
        unique.map(async (key) => {
          const entry = directory.find((item) => item.project.key === key);
          if (!entry) return { key, status: "unavailable" };
          const copyCount = entry.copies.length;
          const page = entry.copies.slice(copyOffset, copyOffset + 3);
          const copies = await Promise.all(page.map(read));
          const end = copyOffset + copies.length;
          return {
            ...entry.project,
            // Checked first so an empty page (an offset past this key's
            // copies), which says nothing about them, stays visible.
            status: copies.every((copy) => copy.status === "available")
              ? "available"
              : copies.every((copy) => copy.status === "unavailable")
                ? "unavailable"
                : "partial",
            copyCount,
            copies,
            nextCopyOffset: end < copyCount ? end : null,
          };
        }),
      );
      return result({ projects });
    },
  );
  return server;
}
