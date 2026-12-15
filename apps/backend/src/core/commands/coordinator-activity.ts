import { coordinatorRuntimeId, type CoordinatorWorkspace } from "@orkestrator/protocol/coordinator";
import { coordinatorActivityByProject } from "@orkestrator/protocol/coordinator-activity";
import type { CommandContext } from "./context.js";

/** Both local icons and node summaries read the same retained observations. */
export function observedCoordinatorActivity(
  workspaces: readonly CoordinatorWorkspace[],
  nativeAgents: NonNullable<CommandContext["nativeAgents"]>,
) {
  return coordinatorActivityByProject(workspaces, (workspace, session) =>
    nativeAgents.sessionActivitySnapshot(
      coordinatorRuntimeId(workspace.id, session.conversationId),
      session.agent,
      session.logicalSessionKey,
      "indicator",
    ),
  );
}
