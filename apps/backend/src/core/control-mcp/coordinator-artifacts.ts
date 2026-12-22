import type { McpServer } from "@modelcontextprotocol/server";
import type { ArtifactToolName } from "@orkestrator/protocol/transcript-artifacts";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import {
  registerTranscriptArtifactTools,
  type TranscriptArtifactToolHost,
} from "../transcript-artifacts/index.js";
import type { CoordinatorControlScope } from "./tools.js";

/**
 * Transcript artifact tools for a coordinator conversation, which has no agent
 * tools server. They write only to that conversation's own transcript, never
 * to the checkout, so a read-only coordinator and its side agents have them.
 *
 * The rest (reading source back, cancelling a preview) stay with workers: every
 * tool here is sent to the provider with each coordinator turn.
 */
const COORDINATOR_ARTIFACT_TOOLS: readonly ArtifactToolName[] = [
  "create_artifact",
  "update_artifact",
  "preview_artifact",
  "publish_artifact",
  "get_artifact_operation",
];

export const COORDINATOR_ARTIFACT_TOOL_CAPABILITIES: ReadonlyArray<readonly [string, string]> =
  COORDINATOR_ARTIFACT_TOOLS.map((tool) => [tool, "discovery"] as const);

export interface CoordinatorArtifacts {
  host: TranscriptArtifactToolHost;
  /** The conversation's tab, from the revalidated workspace, never the caller. */
  tabId: string;
}

export function registerCoordinatorArtifactTools(
  server: McpServer,
  { host, tabId }: CoordinatorArtifacts,
  scope: CoordinatorControlScope,
): void {
  registerTranscriptArtifactTools(
    server,
    host,
    {
      environmentId: coordinatorRuntimeId(scope.coordinatorId, scope.conversationId),
      projectId: scope.projectId,
      tabId,
    },
    // A project's runs belong to its workers' environments, never to this one.
    { sessionBound: true, workflowSnapshots: false },
  );
}
