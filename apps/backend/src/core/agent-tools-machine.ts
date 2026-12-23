/**
 * `get_machine`: which machine an environment's agent runs on.
 *
 * The host name an agent reads from its shell is not the name the user gave
 * the machine in Orkestrator, and inside a container it is the container's.
 * The tool answers from the backend's own profile on every call, in the shape
 * of `list_nodes`' `self`, which only coordinators and operators can call.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { MACHINE_TOOL_NAME, type MachineLoadReport } from "@orkestrator/protocol/machine-load";
import { Schema } from "effect";
import { APP_VERSION } from "./constants.js";
import type { StorageService } from "./storage/index.js";
import { toolInput } from "./tool-schema.js";

/** What the agent tool server needs from the backend to describe its machine. */
export interface MachineToolHost {
  nodeId(): Promise<string>;
  /** The machine's name in Orkestrator, as the user sees and edits it. */
  name(): Promise<string>;
  /** From the load sampler's history, with no I/O. */
  load(): MachineLoadReport;
}

/**
 * The server instructions' line, or "" when the name cannot be read. A client
 * reads instructions once, when it connects, so a machine renamed later is
 * named correctly only by the tool.
 */
export async function machineInstructions(host: MachineToolHost | null): Promise<string> {
  const name = await host?.name().catch(() => null);
  return name
    ? ` This environment runs on the machine named ${JSON.stringify(name)} in Orkestrator; ${MACHINE_TOOL_NAME} has its current name, OS and load.`
    : "";
}

export function registerMachineTool(
  server: McpServer,
  host: MachineToolHost,
  storage: StorageService,
  scope: { environmentId: string },
): void {
  server.registerTool(
    MACHINE_TOOL_NAME,
    {
      title: "Read this machine",
      description:
        "The machine you run on: its name in Orkestrator, OS, size and average load, and whether this environment is a container on it.",
      inputSchema: toolInput(Schema.Struct({})),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      // An unreadable identity or name is null, as in `list_nodes`: it must not
      // cost the agent the OS and load, nor show it the storage error.
      const [nodeId, name, environment] = await Promise.all([
        host.nodeId().catch(() => null),
        host.name().catch(() => null),
        storage.getEnvironment(scope.environmentId),
      ]);
      const value = {
        nodeId,
        name,
        version: APP_VERSION,
        environmentType: environment?.environmentType ?? null,
        machine: { status: "ok", ...host.load() },
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
        structuredContent: value,
      };
    },
  );
}
