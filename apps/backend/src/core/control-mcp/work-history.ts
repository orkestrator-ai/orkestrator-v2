import type { McpServer } from "@modelcontextprotocol/server";
import {
  WORK_HISTORY_LIMITS,
  WORK_KINDS,
  type ListRecentWorkResult,
  withMachineWaits,
} from "@orkestrator/protocol/work-history";
import { Schema } from "effect";
import type { ControlMcpInvoker } from "../control-shared-actions.js";
import { describe, int, str, toolInput } from "../tool-schema.js";
import type { NodeTarget } from "./nodes.js";
import { nodeIdField, readAnnotations, toolResult, type JsonRecord } from "./tool-support.js";

/**
 * Finished builds and Multi Reviews of the coordinator's project
 * (docs/architecture/work-history.md), deleted environments included. A side
 * agent has it too: it reads, and a record holds no content.
 */
export const WORK_HISTORY_TOOL_CAPABILITIES: ReadonlyArray<readonly [string, string]> = [
  ["list_recent_work", "discovery"],
];

export function registerWorkHistoryTool(
  server: McpServer,
  context: {
    invoke: ControlMcpInvoker;
    projectId: string;
    onNode(nodeId: string | undefined): Promise<NodeTarget | null>;
    onNodeResult(target: NodeTarget | null): JsonRecord;
  },
): void {
  server.registerTool(
    "list_recent_work",
    {
      title: "List finished builds and reviews",
      description:
        "List finished build pipelines and Multi Reviews of the last 90 days, newest first, even when their environment is deleted: outcome, step reached, rounds, change size, each step's times, test commands with results and times, and the PR. Times are ms; waitedMs is no running time, machineWaitMs is the machine's part of it. unknown means not recorded.",
      inputSchema: toolInput(
        Schema.Struct({
          kind: Schema.optionalKey(Schema.Literals(WORK_KINDS)),
          limit: Schema.optionalKey(int({ min: 1, max: WORK_HISTORY_LIMITS.maxPage })),
          before: Schema.optionalKey(
            describe(str({ min: 1, max: 300 }), "nextBefore of the previous page."),
          ),
          nodeId: nodeIdField,
        }),
      ),
      annotations: readAnnotations(),
    },
    async ({ nodeId, ...query }) => {
      const target = await context.onNode(nodeId);
      const result = target
        ? await target.call<ListRecentWorkResult>("list_recent_work", {
            projectId: target.projectId,
            ...query,
          })
        : await context.invoke<ListRecentWorkResult>("list_recent_work", {
            projectId: context.projectId,
            ...query,
          });
      return toolResult({
        ...result,
        // An older version on that machine sends its records as it stored them.
        ...(target ? { work: result.work.map(withMachineWaits) } : {}),
        ...context.onNodeResult(target),
      });
    },
  );
}
